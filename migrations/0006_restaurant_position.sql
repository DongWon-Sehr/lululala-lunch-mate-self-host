-- 식당 리스트 지도 보기(카카오맵)의 핀 위치(WGS84). 비어 있으면 map_embed_url 안의 좌표(!2d 경도 !3d 위도)를 쓰고, 그것도 없으면 지도에 안 나온다.
ALTER TABLE restaurant ADD COLUMN lat REAL;
ALTER TABLE restaurant ADD COLUMN lng REAL;
