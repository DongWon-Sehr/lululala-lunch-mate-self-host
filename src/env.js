/**
 * Cloudflare bindings (wrangler.toml [vars], Pages secrets, local .env auto-loaded by wrangler pages dev) → app settings. Called per request (cheap).
 * Throws on a refused setting; the router turns that into a 500 on every request (design-v3 5).
 */
export function loadEnv(src = {}) {
  const env = {
    nodeEnv: src.NODE_ENV || 'development',
    appOrigin: (src.APP_ORIGIN || 'http://localhost:3300').replace(/\/$/, ''),
    appSecret: src.APP_SECRET || '',
    superAdminEmails: (src.SUPER_ADMIN_EMAILS || '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
    google: { clientId: src.GOOGLE_CLIENT_ID || '', clientSecret: src.GOOGLE_CLIENT_SECRET || '' },
    // 방문 통계(관리자 설정, SUPER_ADMIN): 셋 다 있어야 켜진다. 토큰에 Account Analytics Read 권한 필요
    // Cloudflare Turnstile(봇 확인): 둘 다 있을 때만 켠다. 사이트 키는 공개 값
    turnstile: { siteKey: src.TURNSTILE_SITE_KEY || '', secretKey: src.TURNSTILE_SECRET_KEY || '' },
    // 카카오맵 JavaScript 키(식당 리스트 지도 보기): 공개 값, 카카오 앱에 등록한 도메인에서만 동작. 비면 지도 버튼을 숨긴다
    kakaoMapKey: src.KAKAO_MAP_JS_KEY || '',
    cfAnalytics: { token: src.CLOUDFLARE_API_TOKEN || '', accountId: src.CLOUDFLARE_ACCOUNT_ID || '', siteTag: src.CF_ANALYTICS_SITE_TAG || '' },
  };
  env.providers = env.google.clientId && env.google.clientSecret ? ['google'] : [];

  if (env.nodeEnv === 'production') {
    const errors = [];
    if (!env.providers.length) errors.push('활성 OAuth 제공자 없음(Google 키 필요)');
    if (env.appSecret.length < 32) errors.push('APP_SECRET 32자 미만');
    if (!env.appOrigin.startsWith('https://')) errors.push('APP_ORIGIN 이 https:// 가 아님');
    if (env.superAdminEmails.length === 0) errors.push('SUPER_ADMIN_EMAILS 비어 있음');
    if (errors.length) throw new Error(`프로덕션 설정 거부: ${errors.join(', ')}`);
  }
  // Each isolate would invent its own secret, so OAuth states signed in one would fail in another: required everywhere.
  if (!env.appSecret) throw new Error('설정 거부: APP_SECRET 없음(로컬 .env 또는 Cloudflare 시크릿)');
  // Google is the only way in (local dev included), so without its keys nobody could log in.
  if (!env.providers.length) throw new Error('설정 거부: Google 로그인 키 없음(GOOGLE_CLIENT_ID·GOOGLE_CLIENT_SECRET, 로컬 .env 또는 Cloudflare 시크릿)');
  return env;
}
