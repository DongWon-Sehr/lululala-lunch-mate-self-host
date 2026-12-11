-- 방문 통계 상단의 시간대별 방문(1일 보기). app_opens 와 같은 순간(그 브라우저의 오늘 첫 화면)에 그 시각(KST) 칸을 1 올린다. 종류·IP·사용자 id 는 남기지 않는다.
CREATE TABLE IF NOT EXISTS app_open_hours (
  hour  TEXT    NOT NULL PRIMARY KEY, -- YYYY-MM-DDTHH (KST)
  count INTEGER NOT NULL DEFAULT 0
);
