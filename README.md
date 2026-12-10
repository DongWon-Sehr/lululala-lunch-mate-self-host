# 룰루랄라 뉴슐랭 가이드 Self-Host

레거시 GAS 웹앱(`lululala-lunch-mate`)을 Node 24 단일 프로세스 + SQLite 로 옮긴 사내 점심 앱이다. 런타임 npm 의존성은 없다.

- 설계: [docs/architecture/design.md](docs/architecture/design.md)
- 정책: [docs/policies/policy.md](docs/policies/policy.md)
- 진행 상황: [docs/checklists/checklist.md](docs/checklists/checklist.md)

## 로컬 실행

```bash
nvm use            # .nvmrc = 24
npm test

# 시드(선택): seed/ 에 Sheet 내보내기 CSV 와 slack-*-members.csv 를 둔다. 커밋 금지.
# 스키마가 바뀌면 기존 로컬 DB 는 지우고 다시 시드한다(마이그레이션 없음).
# guest.csv 의 expires_on(선택): 없는 날짜면 시드가 줄 번호와 함께 실패한다.
# 재실행 기본은 없는 사용자·부서·제외 인원만 추가하고 기존 사용자는 건드리지 않는다.
# -f(--force)는 기존 사용자를 CSV 로 덮어쓴다: 앱에서 바꾼 이름(본인이 바꾼 이름 포함)·부서·팀·게스트 종료일(CSV 가 비면 지움)·
#   기본 제외 목록·부서 순서가 CSV 값으로, 부서·팀의 개발 조직 표시가 env DEV_ORGS 값으로 돌아간다. ADMIN 이상 역할과 비활성·거절·삭제 상태는 유지. 식당·리뷰 등은 어느 쪽이든 빈 DB 에만 넣는다.
DB_PATH=./data/app.db node scripts/seed.js ./seed          # 또는 npm run seed -- -f

# Fake 로그인으로 기동 (Fake 는 .env 에 넣지 말고 명령줄에서만 켠다)
OAUTH_FAKE_ENABLED=true SUPER_ADMIN_EMAILS=you@example.com node server.js
# http://localhost:3000 → 개발용 로그인(Fake) 에 이메일 입력
```

서버는 `.env` 를 직접 읽지 않는다. 파일로 넘기려면 `node --env-file=.env server.js`. 키 목록은 [.env.example](.env.example).

`NODE_ENV=production` 에서는 다음이면 기동을 거부한다: `OAUTH_FAKE_ENABLED=true`, Google 키 없음, `APP_SECRET` 32자 미만, `APP_ORIGIN` 이 https 아님, `SUPER_ADMIN_EMAILS` 비어 있음. `NODE_ENV` 와 무관하게 `OAUTH_FAKE_ENABLED=true` 인데 `APP_ORIGIN` 이 `http://localhost`·`http://127.0.0.1` 이 아니어도 거부한다. `docker compose` 는 `NODE_ENV=production` 을 고정한다.

## 화면 주소

`/`(식당 리스트), `/wheel`(오늘 뭐먹지?), `/lunch-mate`(누구랑 먹지?), `/hall-of-fame`(명예의 전당), `/mypage`(마이페이지), `/admin`(관리자 설정 · 사용자 관리, ADMIN 이상), `/admin/org`(부서·팀 관리), `/admin/excluded`(기본 제외 인원). 로그인하지 않았으면 `/login` 으로 가고, 로그인 후에는 `/` 로 돌아온다(원래 주소로 돌려보내지 않음). 없는 주소·요청 과다·서버 오류·점검 중(404·429·500·503)은 화면 요청이면 공통 오류 화면([이전으로]·[홈으로])을, API·정적 파일 요청이면 지금처럼 짧은 텍스트·JSON 을 돌려준다.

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

## 배포 (AWS EC2 + Docker + Caddy)

> 배포 방식은 v3.0.0 에서 변경 예정이다.

구성: DNSZi 의 `<HOST>` A 레코드 → EC2 공인 IP → `caddy` 컨테이너(80·443, Let's Encrypt 자동 발급) → `app:3000`. 예시 `<HOST>` = `lunch.example.com`.

1. EC2 준비
   - x86·ARM(Graviton) 모두 된다. 이미지는 서버에서 빌드하고 `node:24-slim`·`caddy:2` 는 amd64·arm64 멀티 아키텍처다.
   - Elastic IP 를 붙여 공인 IP 를 고정한다(재시작 때 IP 가 바뀌면 A 레코드가 깨진다).
   - Security Group 인바운드: TCP `80`·`443` 전체(`0.0.0.0/0`), 선택 UDP `443`(HTTP/3). SSH(22)는 회사 IP 로 제한하거나 열지 않고 SSM Session Manager 로 접속한다. `3000` 은 열지 않는다.
   - Docker Engine 과 Compose 플러그인 설치.
2. DNSZi 에 `<HOST>` A 레코드 → Elastic IP 등록. 전파 확인: `dig +short <HOST>` 가 Elastic IP 를 돌려줘야 한다. 인증서는 전파된 뒤에만 발급된다.
3. 서버 배포 디렉토리(EBS 볼륨 위)에서:

```bash
cp .env.example .env    # NODE_ENV=production, APP_ORIGIN=https://<HOST>, APP_SECRET=$(openssl rand -base64 48), SUPER_ADMIN_EMAILS, OAuth 키
mkdir -p data && sudo chown 1000:1000 data   # 컨테이너는 node(uid 1000) 사용자로 실행

docker compose up -d --build
curl -s http://127.0.0.1:3000/healthz        # ok (서버 안에서 앱 직접 확인)
docker compose logs caddy | grep -i "certificate obtained successfully"   # 인증서 발급 확인
curl -sI https://<HOST>/login | head -1       # HTTP/2 200

# 시드 (seed/ 는 scp 로 올리고 끝나면 지운다). 운영 중 재시드는 기본 실행이 안전하다(새 사람만 추가).
# -f 는 관리자가 화면에서 바꾼 이름·부서·팀·종료일·기본 제외 목록·개발 조직 표시를 CSV·env 값으로 되돌리므로 운영 중에는 쓰지 않는다.
docker compose run --rm -v ./seed:/app/seed app node scripts/seed.js
rm -rf seed
```

- 발급이 안 되면 `docker compose logs caddy` 에서 ACME 오류를 본다. 대개 A 레코드 미전파 또는 80·443 미개방이다. Caddy 가 재시도하므로 원인을 고친 뒤 기다리거나 `docker compose restart caddy`.
- 인증서는 named volume `caddy_data` 에 보존된다. `docker compose down -v` 는 이 볼륨까지 지우므로 쓰지 않는다.
- Caddy 컨테이너에는 `.env` 중 `APP_ORIGIN` 만 넘어간다. 앱 포트는 `127.0.0.1:3000` 에만 열린다.
- 컨테이너 안 DB 는 항상 `/data/app.db`(호스트 `./data/app.db`), 백업은 `/data/backups` 다.
- OAuth redirect URI: `https://<HOST>/auth/callback/google`.
- 마이그레이션 도구가 없다. 운영 DB 가 생긴 뒤 스키마가 바뀌는 버전으로 올릴 때는 이관 절차를 따로 준비한다(로컬처럼 지우고 다시 시드하면 앱에서 쌓인 리뷰·찜 등이 사라진다).

### 서버에 이미 80·443 을 쓰는 프록시(nginx, ALB 등)가 있을 때

- `docker compose up -d --build app` 으로 앱만 띄운다(`caddy` 는 시작되지 않는다).
- 기존 프록시가 HTTPS 를 끝내고 `http://127.0.0.1:3000` 으로 전달한다. 클라이언트 IP 를 위해 `X-Forwarded-For` 를 넘긴다(nginx: `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`). `Host` 는 그대로 둬도 된다(앱은 `APP_ORIGIN` 기준으로 동작).
- ALB 는 인스턴스 밖에서 오므로 `127.0.0.1:3000` 에 닿지 않는다. 이 경우 포트 바인딩을 바꿔야 하며 Security Group 으로 ALB 에서만 3000 을 허용한다.

## 백업·복구

- 서버가 기동 시와 24시간마다 `data/backups/app-YYYYMMDD.db` 를 만들고 최근 `BACKUP_KEEP`(기본 14)개만 남긴다. 서버 밖 사본은 직접 복사한다(주 1회 이상. 예: cron 으로 `aws s3 cp` 를 돌려 S3 버킷에 주기 복사).
- 복구:

```bash
docker compose down
cp data/backups/app-YYYYMMDD.db data/app.db
rm -f data/app.db-wal data/app.db-shm
docker compose up -d
```

- 삭제는 모두 soft delete(`enabled=0`)라, 실수로 지운 식당·리뷰는 DB 에서 `enabled=1` 로 되돌린다.

## 아이콘 출처

파비콘(`web/assets/`)의 그릇 아이콘은 [Phosphor Icons](https://phosphoricons.com) `bowl-food`(bold, `@phosphor-icons/core` 2.1.1)의 SVG path 를 쓴다. MIT License.

## 버전 관리

앱 버전은 `package.json` 의 `version` 한 곳에서만 관리한다. 서버가 시작할 때 읽어 화면 헤더에 `v<version>` 으로 넣으므로, 값을 올리고 재배포하면 화면에 반영된다.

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
