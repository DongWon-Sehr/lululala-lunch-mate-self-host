/**
 * Cloudflare bindings (wrangler.toml [vars], Pages secrets, local .dev.vars) → app settings. Called per request (cheap).
 * Throws on a refused setting; the router turns that into a 500 on every request (design-v3 5).
 */
export function loadEnv(src = {}) {
  const env = {
    nodeEnv: src.NODE_ENV || 'development',
    appOrigin: (src.APP_ORIGIN || 'http://localhost:8788').replace(/\/$/, ''),
    appSecret: src.APP_SECRET || '',
    superAdminEmails: (src.SUPER_ADMIN_EMAILS || '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
    google: { clientId: src.GOOGLE_CLIENT_ID || '', clientSecret: src.GOOGLE_CLIENT_SECRET || '' },
    fakeEnabled: src.OAUTH_FAKE_ENABLED === 'true',
  };
  env.providers = [
    env.google.clientId && env.google.clientSecret && 'google',
    env.fakeEnabled && 'fake',
  ].filter(Boolean);

  if (env.nodeEnv === 'production') {
    const errors = [];
    if (env.fakeEnabled) errors.push('OAUTH_FAKE_ENABLED=true');
    if (!env.providers.some((p) => p !== 'fake')) errors.push('활성 OAuth 제공자 없음(Google 키 필요)');
    if (env.appSecret.length < 32) errors.push('APP_SECRET 32자 미만');
    if (!env.appOrigin.startsWith('https://')) errors.push('APP_ORIGIN 이 https:// 가 아님');
    if (env.superAdminEmails.length === 0) errors.push('SUPER_ADMIN_EMAILS 비어 있음');
    if (errors.length) throw new Error(`프로덕션 설정 거부: ${errors.join(', ')}`);
  }
  // Fake login lets anyone pick any email, so it must never face a public origin, whatever NODE_ENV says.
  if (env.fakeEnabled && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(env.appOrigin)) {
    throw new Error(`설정 거부: OAUTH_FAKE_ENABLED=true 는 APP_ORIGIN 이 http://localhost 또는 http://127.0.0.1 일 때만 허용 (현재 ${env.appOrigin})`);
  }
  // Each isolate would invent its own secret, so OAuth states signed in one would fail in another: required everywhere.
  if (!env.appSecret) throw new Error('설정 거부: APP_SECRET 없음(.dev.vars 또는 Cloudflare 시크릿)');
  return env;
}
