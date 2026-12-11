// Google 지도 "지도 퍼가기" 주소 검사 (design 2.1 apiUpdateRestaurantMap). web/javascript.html 의 #map-embed 블록이 같은 규칙의
// 브라우저용 사본이고, test/map-embed.test.js 가 같은 표로 둘을 함께 검사한다.
export const MAP_EMBED_MAX = 2000;
export const MAP_EMBED_ERROR = '지도 퍼가기 → HTML 복사 로 받은 내용만 사용할 수 있습니다.';

/** 지도 퍼가기 주소 안의 좌표(pb 의 !2d 경도 !3d 위도) → { lat, lng } or null. 지도 보기 핀 위치의 기본값. */
export function embedPosition(url) {
  const m = String(url || '').match(/!2d(-?\d+(?:\.\d+)?)!3d(-?\d+(?:\.\d+)?)/);
  return m && isPosition(Number(m[2]), Number(m[1])) ? { lat: Number(m[2]), lng: Number(m[1]) } : null;
}

/**
 * 좌표 없는 짧은 퍼가기 주소(`!1m5!3m3…`, 장소 id·이름만)는 Google 퍼가기 페이지를 받아 첫 카메라 `[[[고도, 경도, 위도]` 를 읽는다.
 * url 은 parseMapEmbed 를 통과한 www.google.com/maps/embed 주소만. 실패(형식 변경·차단·5초 초과)는 null.
 */
export async function fetchEmbedPosition(url) {
  try {
    const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0', 'accept-language': 'ko' }, signal: AbortSignal.timeout(5000) });
    const m = res.ok && (await res.text()).match(/\[\[\[[\d.]+,(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\]/);
    return m && isPosition(Number(m[2]), Number(m[1])) ? { lat: Number(m[2]), lng: Number(m[1]) } : null;
  } catch (err) {
    console.error(`[map-embed] ${err}`);
    return null;
  }
}

/** 지도 보기 핀으로 받을 좌표: 숫자이고 대략 한국 안(위도 33~39, 경도 124~132). */
export const isPosition = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng) && lat >= 33 && lat <= 39 && lng >= 124 && lng <= 132;

/**
 * Pasted text → { url } or { error }. Empty → { url: '' } (= remove). Pasted HTML is never kept: only the iframe's src is
 * taken (&amp; restored). Allowed: https://www.google.com/maps/embed… (a share link or a /maps/place page cannot be framed).
 */
export function parseMapEmbed(input) {
  const text = String(input ?? '').trim();
  if (!text) return { url: '' };
  let raw = text;
  if (/<iframe\b/i.test(text)) {
    const m = text.match(/\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    if (!m) return { error: MAP_EMBED_ERROR };
    raw = (m[1] ?? m[2]).trim().replace(/&amp;|&#0*38;/gi, '&');
  }
  if (raw.length > MAP_EMBED_MAX) return { error: `지도 주소가 너무 깁니다(${MAP_EMBED_MAX.toLocaleString('en-US')}자 이하).` };
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { error: MAP_EMBED_ERROR };
  }
  if (u.protocol !== 'https:' || u.hostname !== 'www.google.com' || u.port || u.username || u.password || !u.pathname.startsWith('/maps/embed')) {
    return { error: MAP_EMBED_ERROR };
  }
  return { url: u.href };
}
