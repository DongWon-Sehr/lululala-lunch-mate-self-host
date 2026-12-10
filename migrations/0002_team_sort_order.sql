-- 팀 순서(부서 안). 기존 팀은 지금까지 화면 순서(이름순, SQLite 기본 비교)대로 1부터 채운다. 새 팀은 부서 안 마지막.
ALTER TABLE teams ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
UPDATE teams SET sort_order = (SELECT COUNT(*) FROM teams t2 WHERE t2.department_id = teams.department_id AND t2.name <= teams.name);
