// Google 지도 "지도 퍼가기" 주소 검사 (design 2.1 apiUpdateRestaurantMap). web/javascript.html 의 #map-embed 블록이 같은 규칙의
// 브라우저용 사본이고, test/map-embed.test.js 가 같은 표로 둘을 함께 검사한다.
export const MAP_EMBED_MAX = 2000;
export const MAP_EMBED_ERROR = '지도 퍼가기 → HTML 복사 로 받은 내용만 사용할 수 있습니다.';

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
