import { randomBytes } from 'node:crypto';

export function loadEnv(src = process.env) {
  const env = {
    nodeEnv: src.NODE_ENV || 'development',
    port: Number(src.PORT || 3000),
    dbPath: src.DB_PATH || './data/app.db',
    appOrigin: (src.APP_ORIGIN || 'http://localhost:3000').replace(/\/$/, ''),
    appSecret: src.APP_SECRET || '',
    superAdminEmails: (src.SUPER_ADMIN_EMAILS || '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
    google: { clientId: src.GOOGLE_CLIENT_ID || '', clientSecret: src.GOOGLE_CLIENT_SECRET || '' },
    fakeEnabled: src.OAUTH_FAKE_ENABLED === 'true',
    backupDir: src.BACKUP_DIR || './data/backups',
    backupKeep: Number(src.BACKUP_KEEP || 14),
    // 본부 표시 순서(쉼표 구분). 시드가 부서 공백을 지우므로 같은 방식으로 비교한다.
    departmentOrder: (src.DEPARTMENT_ORDER || '').split(',').map((s) => s.replace(/\s/g, '')).filter(Boolean),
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
    if (errors.length) throw new Error(`프로덕션 기동 거부: ${errors.join(', ')}`);
  }
  // Fake login lets anyone pick any email, so it must never face a public origin, whatever NODE_ENV says.
  if (env.fakeEnabled && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(env.appOrigin)) {
    throw new Error(`기동 거부: OAUTH_FAKE_ENABLED=true 는 APP_ORIGIN 이 http://localhost 또는 http://127.0.0.1 일 때만 허용 (현재 ${env.appOrigin})`);
  }
  // Dev only: a per-process secret just invalidates in-flight OAuth states on restart.
  if (!env.appSecret) env.appSecret = randomBytes(32).toString('hex');
  return env;
}
