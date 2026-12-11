-- 유입 출처(방문 통계). 로그인 화면·앱 화면 HTML 을 내줄 때 그 브라우저가 오늘(KST) 처음이면(쿠키 llm_src) 요청의 Referer·User-Agent 로 출처를 판별해 그날·출처 칸을 1 올린다. IP·사용자 id·전체 Referer 주소는 남기지 않는다(호스트만).
CREATE TABLE IF NOT EXISTS app_sources (
  date   TEXT    NOT NULL, -- YYYY-MM-DD (KST)
  source TEXT    NOT NULL, -- kakao·instagram·…·direct, 그 밖의 사이트는 참조 호스트
  count  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date, source)
);
