-- 하루 방문 브라우저 수(방문 통계의 로그인 vs 둘러보기). 화면 HTML 을 내줄 때 그 브라우저가 오늘(KST) 처음이면(쿠키 llm_seen) 그날·종류 칸을 1 올린다. IP·사용자 id 는 남기지 않는다.
CREATE TABLE IF NOT EXISTS app_opens (
  date  TEXT    NOT NULL,                                   -- YYYY-MM-DD (KST)
  kind  TEXT    NOT NULL CHECK (kind IN ('member', 'viewer')), -- member = 로그인(모든 역할), viewer = 둘러보기
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date, kind)
);
