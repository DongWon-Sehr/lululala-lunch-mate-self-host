# 룰루랄라 뉴슐랭 가이드 Self-Host

레거시 GAS 웹앱(`lululala-lunch-mate`)을 옮긴 사내 점심 앱이다. v3 부터 Cloudflare Pages(정적 파일) + Pages Functions(서버) + D1(SQLite) 에서 돈다. 런타임 npm 의존성은 없고 개발 도구로 `wrangler` 만 쓴다.

- 설계: [docs/architecture/design.md](docs/architecture/design.md) · Cloudflare 전환: [design-v3-cloudflare.md](docs/architecture/design-v3-cloudflare.md)
- 정책: [docs/policies/policy.md](docs/policies/policy.md)
- 진행 상황: [docs/checklists/checklist.md](docs/checklists/checklist.md)

## 로컬 개발

```bash
nvm use                         # .nvmrc = 24 (테스트·시드가 node:sqlite 를 씀)
npm ci
npm test                        # node:test, D1 모양 shim 위에서 handle() 을 직접 부름

cp .env.example .env            # 값 채우기: APP_SECRET·GOOGLE_CLIENT_ID·GOOGLE_CLIENT_SECRET 필수, SUPER_ADMIN_EMAILS 에 내 Google 이메일. 커밋 금지
npm run dev                     # build → 로컬 D1 마이그레이션 → wrangler pages dev --port 3300 (.env 자동 로드, http://localhost:3300)
# http://localhost:3300/login → Google 로그인. SUPER_ADMIN_EMAILS 의 이메일이면 바로 관리자. 개발용(가짜) 로그인은 없다(v3.1.0 에서 제거)

npm run smoke                   # 실제 런타임(workerd + 로컬 D1) 스모크. 임시 폴더를 써서 내 로컬 D1 은 건드리지 않음
```

- 로컬 값은 `.env`(gitignore, 키 목록 [.env.example](.env.example), `wrangler pages dev` 가 실행 폴더의 `.env` 를 자동으로 읽음. `.dev.vars` 가 있으면 그쪽을 읽고 `.env` 는 무시하므로 만들지 않는다). Google 콘솔 OAuth 클라이언트의 로컬 리디렉션 URI 는 `http://localhost:3300/auth/callback/google` 하나다. 운영 값은 GitHub environment `prod` 에만 있고 배포 때 Cloudflare 시크릿으로 넘어간다.
- 로컬 D1 은 `.wrangler/state` 에 있다(gitignore). 지우면 빈 DB 에서 다시 시작한다.
- 화면(`web/*.html`)을 고치면 `npm run build`(또는 `npm run dev` 재시작)로 다시 조립한다. HTML 은 빌드 때 `src/generated/pages.js` 로 묶인다.
- 설정 거부: `NODE_ENV=production` 에서 Google 키 없음, `APP_SECRET` 32자 미만, `APP_ORIGIN` 이 https 아님, `SUPER_ADMIN_EMAILS` 비어 있음이면, 그리고 `NODE_ENV` 와 무관하게 `APP_SECRET` 이나 Google 키(`GOOGLE_CLIENT_ID`·`GOOGLE_CLIENT_SECRET`)가 없으면 모든 요청이 500 이다(로그에 이유, 로그인 수단이 Google 하나뿐이라 로컬도 필수).
- 테이블 변경: `npx wrangler d1 migrations create lululala-lunchmate <이름>` → `migrations/NNNN_이름.sql`. 배포가 코드보다 먼저 적용하므로 옛 코드와 호환되게(추가만) 쓰고, 삭제·이름 변경은 다음 배포에서 한다.

## 시딩 (`seed/` → D1)

`seed/` 에 Sheet 내보내기 CSV 와 `slack-*-members.csv` 를 둔다(커밋 금지). 시드는 D1 을 읽어 메모리 SQLite 에서 계산한 뒤 SQL 파일 하나로 보낸다.

```bash
npm run seed -- --dry-run                 # 로컬 D1: 요약만(보내지 않음)
npm run seed                              # 로컬 D1 에 적용
DEPARTMENT_ORDER=임원,경영지원본부 DEV_ORGS=솔루션개발본부 npm run seed -- --remote --dry-run   # 운영: 먼저 요약
DEPARTMENT_ORDER=임원,경영지원본부 DEV_ORGS=솔루션개발본부 npm run seed -- --remote             # 운영 적용(y 확인)
```

- 기본 대상은 로컬 D1 이다. `--remote` 일 때만 운영이고, 실행 전에 `npx wrangler whoami` 결과(로그인 이메일·계정)를 보여 준다. 계정을 두 개 쓰면 여기서 확인한다. Cloudflare 권한은 `npx wrangler login` 으로 받고 토큰을 파일에 두지 않는다.
- 재실행 기본은 없는 사용자·부서·제외 인원만 추가하고 기존 사용자는 건드리지 않는다. `-f`(`--force`)는 기존 사용자를 CSV 로 덮어쓴다: 앱에서 바꾼 이름(본인이 바꾼 이름 포함)·부서·팀·게스트 종료일(CSV 가 비면 지움)·기본 제외 목록·부서 순서가 CSV 값으로, 개발 조직 표시가 `DEV_ORGS` 값으로 돌아간다. ADMIN 이상 역할과 비활성·거절·삭제 상태는 유지. 식당·리뷰 등은 어느 쪽이든 식당 표가 비었을 때만 넣는다. 운영 중에는 `-f` 를 쓰지 않는다.
- `--remote -f` 는 DB 이름을 직접 입력해야 진행하고, 적용 직전 `data/backups/d1-before-seed-<시각>.sql` 로 export 한다(개인정보 포함, gitignore).
- `guest.csv` 의 `expires_on`(선택): 없는 날짜면 시드가 줄 번호와 함께 실패한다(아무것도 보내지 않음).
- `DEPARTMENT_ORDER`·`DEV_ORGS` 는 시드 실행 때 셸 환경변수로만 넘긴다(앱은 읽지 않음).
- 중간에 실패하면 같은 명령을 다시 실행한다(새 스냅샷에서 다시 계산). 식당 데이터가 일부만 들어간 채 실패했으면 Time Travel 로 적용 직전으로 되돌린 뒤 다시 실행한다(아래 백업·복구).

## 화면 주소

`/restaurants`(식당 리스트, `/` 는 여기로 302), `/restaurants/<식당 id>`(식당 상세 모달), `/wheel`(오늘 뭐먹지?), `/lunch-mate`(누구랑 먹지?), `/hall-of-fame`(명예의 전당), `/mypage`(마이페이지), `/admin`(관리자 설정 · 사용자 관리, ADMIN 이상), `/admin/org`(부서·팀 관리), `/admin/excluded`(기본 제외 인원). 로그인하지 않았으면 `/login` 으로 가고(로그인 없이 둘러보기면 `/restaurants`(상세 포함)·`/wheel`·`/lunch-mate`·`/hall-of-fame` 만 읽기 전용, 나머지 주소는 `/restaurants` 로), 로그인 후에는 `/restaurants` 로 간다(원래 주소로 돌려보내지 않음). 없는 주소·서버 오류·점검 중(404·500·503)은 화면 요청이면 공통 오류 화면([이전으로]·[홈으로])을, API·정적 파일 요청이면 지금처럼 짧은 텍스트·JSON 을 돌려준다.

## 사용자·부서 관리

ADMIN 이상이 헤더 프로필 왼쪽의 톱니바퀴 아이콘(관리자 설정) → 사용자 관리·부서·팀 관리·기본 제외 인원 탭에서 한다. 자세한 규칙은 [policy.md](docs/policies/policy.md) 1.3·1.4·2장.

- 새 사람 들이기: (1) [사전 계정 등록]에 이메일(이름·부서·팀·역할은 선택)을 넣어 두면 그 사람은 첫 Google 로그인 때 바로 들어온다. (2) 등록하지 않은 사람은 Google 로그인 → 승인 대기 → 관리자가 [승인] 폼에서 역할을 골라 승인한다.
- 게스트는 역할 `GUEST` 이고 종료일이 필수다(그날 KST 자정까지 이용, 다음 날 자동 비활성화). 시드 게스트의 종료일은 `guest.csv` 의 `expires_on`(`YYYY-MM-DD`, 선택)에서 온다. 비어 있으면 목록의 "종료일 미지정" 을 보고 지정한다.
- 역할·상태 변경·삭제는 자기 역할 이하의 다른 사용자에게만 된다. `SUPER_ADMIN_EMAILS` 의 이메일은 앱에서 바꿀 수 없다(env 는 부여만 한다).
- 부서·팀은 부서·팀 관리 탭에서 추가·이름 수정·순서 변경·삭제한다(소속 인원이 있으면 삭제 불가). 사용자 [수정]에서 목록에 없는 이름을 "새로 추가" 로 넣어도 만들어진다. 누구랑 먹지? 의 부서 순서는 이 탭의 순서이고 새로고침 없이 반영된다. env `DEPARTMENT_ORDER` 는 시드가 부서를 처음 만들 때의 초기 순서로만 쓴다.
- 누구랑 먹지? 의 "개발/비개발 골고루 섞기" 는 부서·팀의 "개발 조직" 체크(부서·팀 관리 폼)로 개발 인원을 가린다. 부서를 체크하면 소속 팀·인원 모두, 팀만 체크하면 그 팀만 개발이다. 개발 조직에는 `DEV` 배지가 붙는다. 시드 초기값은 env `DEV_ORGS`(예: `솔루션개발본부`, `부서/팀` 도 가능).
- 사용자 관리의 승인 대기 표는 `PENDING` 만 보인다. 전체 사용자 표의 상태 라벨은 활성(APPROVED)·비활성(DISABLED)·삭제(DELETED)·거절(REJECTED)이고, 기본은 활성·비활성만 보이며 "삭제 포함"·"승인 거절 포함" 체크박스로 더한다. 거절한 사람은 "승인 거절 포함" → 케밥 [다시 승인]으로 승인한다. 역할 배지는 게스트·멤버·관리자·슈퍼관리자(등급이 높을수록 진한 색).
- 삭제는 소프트 삭제다. 로그인 정보는 지우고 이름·작성 기록은 남는다("삭제 포함" 에서 흐린 읽기 전용 행으로 보이고, 앱에서 되살리는 동작은 없다). 다시 로그인하면 승인 대기부터 시작하고, 같은 이메일을 사전 계정 등록해도 된다.

## 식당 위치 정보

식당 상세의 [위치 정보 수정하기](로그인한 누구나, 식당 수정과 같은 권한)에서 Google 지도 **공유** → **지도 퍼가기** → **HTML 복사** 로 받은 내용을 붙여넣으면 그 지도를 보인다. 서버는 iframe 의 주소(`https://www.google.com/maps/embed…`)만 검사해 저장하고 HTML 은 저장하지 않는다. 값이 없으면 시드의 `location`(없으면 식당 이름)으로 검색한 지도를 보인다.

## 배포 (Cloudflare Pages + D1, GitHub Actions)

구성: 개인 Cloudflare 계정의 Pages 프로젝트 `lululala-lunchmate`(주소 `https://lululala-lunchmate.pages.dev`), D1 `lululala-lunchmate`(바인딩 `DB`). `/assets/*` 는 정적 파일, 나머지 경로는 `functions/[[path]].js` → `src/app.js`.

- PR: `.github/workflows/ci.yml` — `npm test` → `npm run build` → `npm run smoke`.
- `main` 머지(push): `.github/workflows/deploy.yml` — CI → Pages 프로젝트 확인(없으면 생성) → D1 확인(없으면 생성, `wrangler.toml` 의 ID 와 대조) → `d1 migrations apply --remote` → Pages 시크릿 일괄 설정 → `pages deploy dist --branch=main` → `/healthz` 확인. 머지가 곧 운영 배포다.
- GitHub environment `prod`: 시크릿 `CLOUDFLARE_API_TOKEN`(Account › Cloudflare Pages › Edit, Account › D1 › Edit, 방문 통계용 Account › Account Analytics › Read — 배포가 이 토큰·계정 id 를 Pages 시크릿으로도 넘겨 서버가 통계를 읽는다)·`CLOUDFLARE_ACCOUNT_ID`·`GOOGLE_CLIENT_ID`·`GOOGLE_CLIENT_SECRET`·`APP_SECRET`·`SUPER_ADMIN_EMAILS`, 변수 `CF_PAGES_PROJECT`·`APP_ORIGIN`. 배포마다 GitHub 쪽 값으로 Cloudflare 시크릿을 덮어쓴다. `NODE_ENV=production` 은 `wrangler.toml` `[vars]`.
- 무료 범위: Functions 요청 10만/일, D1 읽기 500만 행·쓰기 10만 행/일(한국 시간 09:00 초기화), 요청당 CPU 10 ms. 사용량은 대시보드에서 주 1회 본다(design-v3 12.1).

### 첫 배포

1. `wrangler.toml` 의 `database_id` 는 자리표시자(`00000000-…`)로 커밋돼 있다. 첫 배포 워크플로가 D1 을 만들고 이번 실행에서만 실제 ID 로 바꾼 뒤 경고로 ID 를 알려 준다 → 그 ID 를 `wrangler.toml` 에 넣는 PR 을 머지한다. 이후 ID 가 계정의 D1 과 다르면 배포가 멈춘다(엉뚱한 계정·DB 방지).
2. Cloudflare 대시보드 › Workers & Pages › `lululala-lunchmate` › Deployments 에서 배포가 Production 으로 표시되는지 본다(`--branch=main`).
3. Google Cloud 콘솔 OAuth 클라이언트: 승인된 리디렉션 URI `https://lululala-lunchmate.pages.dev/auth/callback/google`(로컬 개발은 `http://localhost:3300/auth/callback/google` 하나), 승인된 JavaScript 원본 `https://lululala-lunchmate.pages.dev`, 동의 화면 홈페이지·개인정보처리방침(`/privacy`)·승인된 도메인.
4. 첫 시딩: 위 "시딩" 의 `--remote --dry-run` → `--remote`.

- 배포마다 생기는 해시 주소(`<hash>.lululala-lunchmate.pages.dev`)에서는 로그인·RPC 가 되지 않는다(Origin 검사, 의도한 동작).
- 코드 롤백: 대시보드 Deployments 에서 이전 배포로 되돌린다. 마이그레이션은 되돌리지 않으므로 항상 옛 코드와 호환되게 쓴다.
- rate limit: `pages.dev` 에는 쓸 수 있는 수단이 없어 앱 limiter 를 두지 않는다(Cloudflare 기본 DDoS 방어만).

### 나중에 도메인을 연결할 때

1. Pages 프로젝트 › Custom domains 에 서브도메인 추가(그 도메인의 DNS 에 CNAME `lululala-lunchmate.pages.dev`, Cloudflare 존이면 자동).
2. GitHub 변수 `APP_ORIGIN` 을 새 주소로 바꾸고 다시 배포(기존 세션 쿠키는 새 주소에서 안 보이므로 전원 다시 로그인).
3. Google 콘솔에 새 리디렉션 URI·JavaScript 원본·승인된 도메인 추가.
4. 그 존의 Security › WAF › Rate limiting rules 에 무료 규칙 1개: URI Path 가 `/auth/` 로 시작, IP 기준, 10초 창(예: 10초에 20회 초과 시 차단). `*.pages.dev` 에는 적용되지 않는다.

## 백업·복구

- D1 Time Travel 이 최근 7일(무료) 안의 어느 시점으로든 되돌린다. 따로 켤 것은 없다.

```bash
npx wrangler d1 time-travel info lululala-lunchmate                                # 현재 bookmark
npx wrangler d1 time-travel restore lululala-lunchmate --timestamp=2026-12-10T09:00:00+09:00   # 덮어쓰기, 되돌릴 bookmark 를 돌려줌
npx wrangler d1 export lululala-lunchmate --remote --output data/backups/manual-$(date +%Y%m%d).sql  # 큰 작업 전 수동 사본(gitignore)
```

- 7일이 지난 손상은 복구할 수 없으므로 시드 `-f` 같은 큰 작업 전에는 export 사본을 남긴다(시드 `--remote -f` 는 자동). export 는 실행 중 DB 요청을 잠시 막는다.
- 삭제는 모두 soft delete(`enabled=0`)라, 실수로 지운 식당·리뷰는 `npx wrangler d1 execute lululala-lunchmate --remote --command "UPDATE …"` 로 `enabled=1` 로 되돌린다.

## 아이콘 출처

파비콘(`web/assets/`)의 그릇 아이콘은 [Phosphor Icons](https://phosphoricons.com) `bowl-food`(bold, `@phosphor-icons/core` 2.1.1)의 SVG path 를 쓴다. MIT License.

## 버전 관리

앱 버전은 `package.json` 의 `version` 한 곳에서만 관리한다. `npm run build` 가 읽어 화면 헤더에 `v<version>` 으로 넣으므로, 값을 올리고 배포하면 화면에 반영된다.

- v3.9.0: 방문 통계에 로그인 vs 둘러보기 — 하루 방문 브라우저 수를 서버가 셈(쿠키 `llm_seen` 에 날짜만, IP·사용자 id 저장 없음, D1 `app_opens`), 도넛·날짜별 누적 막대.
- v3.8.0: 관리자 설정 → 방문 통계(관리자 이상): Cloudflare Web Analytics 를 서버가 불러와 기간(24시간·7일·30일)별 조회·방문, 시간대·일별 막대, 국가별 회전 지구본(CDN 실패 시 목록만)·국기 목록, 메뉴별·식당별 TOP 10, 유입 경로, 기기 도넛. 설정은 `.env.example` 의 방문 통계 항목.
- v3.7.1: 방문 통계 — Cloudflare Web Analytics 비컨(쿠키 없음, 메뉴·식당 상세 주소별 조회는 Cloudflare 대시보드 Web Analytics), 개인정보 처리방침에 방문 통계 항목.
- v3.7.0: 메뉴·상세 주소 — 메인 `/` 는 식당 리스트 `/restaurants` 로 보내고, 식당 상세 모달을 열면 주소가 `/restaurants/<id>`(뒤로 가기로 닫힘, 그 주소로 바로 들어오면 모달이 열림). 메뉴·식당별 방문을 주소로 볼 수 있게.
- v3.6.2: 둘러보기 안내 문구 정리(로그인 화면 메뉴 안내 삭제, 프로필 팝업은 로그인하면 할 수 있는 것만), 로그인 화면 소개 문구를 두 문단으로, 미리보기 설명에서 "로그인 없이 둘러보기도 OK 👀" 삭제(카톡에서 잘려 보임).
- v3.6.1: 누구랑 먹지? 모바일에서 결과 이미지를 복사해도 PC 처럼 가로(3열)로, 편성 기준 버튼 "조 개수 기준".
- v3.6.0: 둘러보기에서 누구랑 먹지? 열기 — 임직원 명단 없이 이름을 직접 입력해 기본 랜덤 섞기로 조 편성(섞기 옵션 숨김). 현재 참여 인원에 직접 추가한 사람 포함.
- v3.5.0: 명예의 전당에서 식당(맛집 랭킹·논란의 맛집·요즘 핫플)을 누르면 읽기 전용 상세 모달.
- v3.4.2: 오늘 뭐먹지? 핀이 못에 튕길 때 핀과 못 사이가 떠 보이던 문제 — 닿음을 실제 핀·못 그림 모양으로 계산.
- v3.4.1: 미리보기 이미지 주소에 `?v=<버전>` 을 붙여 카톡이 예전 이미지를 계속 쓰지 않게 함(이미지를 바꾸면 버전을 올려 배포한 뒤 공유 디버거에서 캐시 초기화).
- v3.4.0: 둘러보기에서 명예의 전당 공개(이름·사진은 요청마다 새로 섞는 랜덤 별명·동물 이모지로 가림), 링크 미리보기 이미지에서 원판 무늬 제거.
- v3.3.1: 링크 미리보기(카톡·슬랙): 로그인 페이지 제목·소개·미리보기 이미지(`web/assets/og.png`). 이미지·문구를 바꾸면 카톡 캐시를 [카카오 공유 디버거](https://developers.kakao.com/tool/debugger/sharing)에서 초기화한다(운영 주소 입력 → 캐시 초기화).
- v3.3.0: 공개 서비스 전환 — 로그인 없이 둘러보기(식당 리스트·오늘 뭐먹지? 읽기 전용, 서버가 읽기 RPC 만 허용), 로그인 화면 소개 문구, 상세 모달 리뷰 수 표시 수정.
- v3.2.0: 식당 리스트 검색·필터 변경 시 1쪽으로, 오늘 뭐먹지? 후보 X 넓힘·태그 검색·[#배달]·[#밖밥]·도는 중 후보 변경 막기.
- v3.1.0 (DB 마이그레이션 `0002_team_sort_order.sql`, 배포 때 자동 적용):
  - 식당 메뉴: 한 곳에 최대 15개(서버 판정, 수정 화면 `n/15`·15개면 [메뉴 추가] 비활성). 보기 화면은 대표 3개만 보이고 가운데 `더보기 (+N)`·`접기`(화살표 회전). 모바일 수정 화면 메뉴 입력 줄 넘침 수정.
  - 관리자 설정: 화면 폭 확대, 사용자 표(승인 대기·전체) 이름 왼쪽 프로필 이미지(Google 사진, 없으면 생성 아바타), 모바일은 표 대신 카드 목록(정렬 선택, 가로 스크롤 없음). 기본 제외 인원 설명에 "'누구랑 먹지?' 메뉴에서" 를 넣음.
  - 부서·팀 관리: ↑↓ 버튼 대신 ⋮⋮ 핸들 끌어 놓기(마우스·터치, 키보드 ↑↓)로 순서 변경, 팀은 세로 목록·다른 부서로 이동(소속 인원의 부서도 함께, 확인창). 팀 순서 컬럼(`teams.sort_order`)을 누구랑 먹지? 팀 순서도 따름.
  - 누구랑 먹지?: 섞기 옵션 "기본 랜덤 섞기"(위·기본)·"개발/비개발 골고루 섞기"(아래), 모바일에서 안내 문구를 "참여 인원 선택" 위로.
  - 식당 리스트: 상호명 검색은 항상 보이고 "필터" 만 접힘, 모바일 카드의 순번 제거.
  - 오늘 뭐먹지? 원판: 주황·흰 3색 칸과 경계 못, 칸 수에 맞춘 라벨 크기·말줄임, 못에 걸렸다 스프링으로 돌아오는 물방울 핀, 감속 회전, 회전 중 🥁, 결과는 원판 위 카드(X·Esc 로 닫기), 동작 줄이기 설정이어도 원판은 회전(🥁·카드 등장 애니메이션만 끔, v3.1.1).
  - 명예의 전당: 메뉴 등록 점수 2점 → 1점, 상위 3명 시상대 높이(1위 > 2위 > 3위)·2위·3위 색 대비 조정.
  - 모바일 헤더 메뉴 탭은 한 줄, 넘치면 가로 스와이프(스크롤바 숨김, 활성 탭이 보이게).
  - 개발용(Fake) 로그인 제거: 로컬도 Google 로그인, `npm run dev` 는 포트 3300·실행 폴더 `.env` 자동 로드(`.dev.vars.example` → `.env.example`). 스모크는 임시 D1 에 세션 행을 넣어 확인.
  - CI: `actions/checkout`·`actions/setup-node` v5(Node 24 런타임).
- v3.0.0: Cloudflare 전환. Node 서버·Docker·Caddy → Cloudflare Pages + Pages Functions + D1, `main` 머지 시 GitHub Actions 로 테스트·마이그레이션·배포. 서버 코드 전부 비동기 D1(여러 문장 쓰기는 `batch()` 로 원자적), 화면 조립은 빌드 시점, 게스트 만료·세션 정리는 로그인·세션 연장 때, 백업은 D1 Time Travel, 시딩은 로컬에서 D1 으로(`--remote`·`--dry-run`), 로컬 설정은 `.dev.vars`. 앱 rate limit(429) 삭제, `SUPER_ADMIN_EMAILS` 는 로그인 때 적용. 화면 동작·문구는 그대로.
- v2.1.1: 관리자 설정 전체 사용자 표의 역할 드롭다운을 테두리 없이(배지+화살표, hover 옅은 배경·키보드 focus 링) 가장 긴 역할 폭으로 통일(`AppSelect` 의 `uniformWidth`·`borderless`), 체크박스 문구 "거절 포함" → "승인 거절 포함".
- v2.1.0 (스키마 변경 → 로컬 DB 재시드):
  - 부서·팀 분리(`departments`·`teams` 표)와 부서·팀 관리 탭(추가·이름 수정·순서·삭제, 소속 인원이 있으면 삭제 불가), 관리자 변경 후 누구랑 먹지? 명단·부서 순서 즉시 반영.
  - 관리자 설정 가로 탭(`/admin`·`/admin/org`·`/admin/excluded`, 주소 직접 진입·새로고침·뒤로 가기 유지).
  - 공통 컴포넌트: 부서·팀 콤보박스(`AppCombobox`, 목록에 없는 이름은 "새로 추가"), 표 머리 정렬(`AppSortHeader`, 사용자 표 모든 열 정렬), 기본 제외 인원 선택기 교체.
  - 개발 조직 플래그: 부서·팀 "개발 조직" 체크(부서는 소속 팀에 승계)로 누구랑 먹지? 개발/비개발 섞기, `DEV` 배지, 시드 초기값 env `DEV_ORGS`.
  - 공통 오류 화면(404·429·500·503, 화면 요청만).
  - 로그인 화면 개편(로고, Google 버튼 정리), 승인 대기 화면 로고.
  - 사용자 상태 라벨(활성·비활성·삭제·거절)과 전체 사용자 표 "삭제 포함"·"거절 포함" 필터, 승인 대기 표는 PENDING 만, 역할 배지 한글 라벨·색 재정의.
  - 식당 위치 정보 수정(Google 지도 퍼가기 주소, `restaurant.map_embed_url`).
  - 시드 재실행 규칙: 기본은 없는 사용자·부서·제외 인원만 추가, `-f` 는 기존 사용자·제외 목록·부서 순서·개발 조직 표시를 CSV·env 값으로 덮어씀. 시드 게스트 종료일(`guest.csv` 의 `expires_on`).
  - 레거시 Google Sheet·Apps Script 연동 잔재 제거.
- v2.0.0: 자체 호스팅 전환. Node 24 + SQLite 단일 서버, Google 로그인 + 관리자 승인제, 관리자 설정 화면 분리(사용자 관리: 사전 계정 등록·역할 4단계·GUEST 종료일·소프트 삭제, 기본 제외 인원), 메뉴별 주소, Google 프로필 사진·기본 아바타, 본인 이름 수정, 리뷰 작성자 이메일 비공개, 명예의 전당에 게스트·탈퇴자 포함, 일일 백업·만료 세션 정리, 역할 드롭다운·케밥 메뉴, 식당 리스트 번호·범위 표시와 필터 기본 접힘, 파비콘.
