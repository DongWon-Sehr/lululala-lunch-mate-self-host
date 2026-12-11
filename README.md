# 룰루랄라 뉴슐랭 가이드 Self-Host

함께 먹어 본 식당을 모으고 고르는 점심 앱이다. 식당 리스트·리뷰·찜, 오늘 뭐먹지?(원판), 누구랑 먹지?(조 편성), 명예의 전당, 관리자 설정(사용자·부서·방문 통계)을 제공한다. 로그인은 Google + 관리자 승인제이고, 로그인 없이 읽기 전용으로 둘러볼 수 있다.

Cloudflare Pages(정적 파일) + Pages Functions(서버) + D1(SQLite) 에서 돈다. 런타임 npm 의존성은 없고 개발 도구로 `wrangler` 만 쓴다.

## 빠른 시작

```bash
nvm use                 # Node 24 (.nvmrc)
npm ci
npm test
cp .env.example .env    # APP_SECRET·GOOGLE_CLIENT_ID·GOOGLE_CLIENT_SECRET·SUPER_ADMIN_EMAILS 채우기. 커밋 금지
npm run dev             # http://localhost:3300 (빌드 → 로컬 D1 마이그레이션 → wrangler pages dev)
npm run smoke           # 실제 런타임 스모크(임시 D1)
```

`main` 머지가 곧 운영 배포다(GitHub Actions). 시딩·배포·백업 절차는 운영 가이드를 본다.

## 문서

- [운영 가이드](docs/operations/operations.md): 로컬 개발, 시딩, 화면 주소, 사용자·부서 관리, 배포, 백업·복구
- [변경 이력](docs/CHANGELOG.md)
- [설계](docs/architecture/design.md) · [Cloudflare 전환 설계](docs/architecture/design-v3-cloudflare.md)
- [정책](docs/policies/policy.md) · [진행 체크리스트](docs/checklists/checklist.md)

## 아이콘 출처

파비콘(`web/assets/`)의 그릇 아이콘은 [Phosphor Icons](https://phosphoricons.com) `bowl-food`(bold, `@phosphor-icons/core` 2.1.1, MIT License).
