import { randomUUID } from 'node:crypto';
import { safeGooglePhoto } from '../avatar.js';
import { parseCookies, serializeCookie } from './cookies.js';
import { issueOAuthState, verifyOAuthState } from './oauth-state.js';
import { applySuperAdmins, createSession, isExpiredGuest, loadUserBySessionToken, revokeSession } from './session.js';

export const SESSION_COOKIE = 'llm_session';
// 로그인 없이 둘러보기(읽기 전용). 비밀이 아니다: 주는 권한이 공개해도 되는 읽기뿐이라 서명하지 않는다.
export const VIEWER_COOKIE = 'llm_viewer';
const VIEWER_MAX_AGE = 30 * 24 * 60 * 60;
/** 둘러보기 사용자. users 행이 없고 role 은 어떤 등급보다 낮다(hasRole 은 늘 false). */
export const VIEWER = Object.freeze({ id: null, session_id: null, email: '', name: '', role: 'VIEWER', viewer: true });
const STATE_COOKIE = 'llm_oauth_state';
const PENDING_REASONS = ['pending', 'rejected', 'disabled', 'no_email', 'expired'];

// Keeps only the <!--key-->...<!--/key--> blocks whose key is in `keep`.
export const keepBlocks = (html, keys, keep) =>
  keys.reduce(
    (out, k) => out.replace(new RegExp(`<!--${k}-->([\\s\\S]*?)<!--/${k}-->`, 'g'), keep.includes(k) ? '$1' : ''),
    html,
  );

export function assertSameOrigin(request, appOrigin) {
  const origin = request.headers.get('origin');
  if (origin) return origin.replace(/\/$/, '') === appOrigin;
  const referer = request.headers.get('referer');
  if (!referer) return false;
  try {
    return new URL(referer).origin === appOrigin;
  } catch {
    return false;
  }
}

/** Cloudflare sets CF-Connecting-IP to the real client address (design-v3 7.4); recorded on the session only. */
export const clientIp = (request) => request.headers.get('cf-connecting-ip') || null;

/** 세션 사용자, 없으면 둘러보기 쿠키가 있을 때 VIEWER, 둘 다 없으면 null. */
export async function currentUser(app, request) {
  const cookies = parseCookies(request.headers.get('cookie'));
  return (await loadUserBySessionToken(app.db, cookies[SESSION_COOKIE])) || (cookies[VIEWER_COOKIE] === '1' ? VIEWER : null);
}

const redirect = (location, cookies = []) => {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  for (const c of cookies) headers.append('Set-Cookie', c);
  return new Response(null, { status: 302, headers });
};

const FAVICON_LINKS =
  '<link rel="icon" type="image/svg+xml" href="/assets/favicon.svg" />\n' +
  '<link rel="icon" type="image/png" sizes="32x32" href="/assets/favicon-32.png" />\n' +
  '<link rel="apple-touch-icon" href="/assets/apple-touch-icon.png" />\n';

/** Every HTML page goes through here, so the favicon links are added once for all of them. */
export const sendHtml = (status, html, extraHeaders = {}) =>
  // Anti-clickjacking: no one may frame our pages. Iframes the app itself embeds are unaffected.
  new Response(html.replace('</head>', FAVICON_LINKS + '</head>'), {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "frame-ancestors 'none'",
      ...extraHeaders,
    },
  });

/**
 * Find-or-create by verified email (design 4.3 step 4) as one atomic batch (design-v3 6.4 #1): the exists/new branch is an
 * UPSERT, so nothing is read before writing. Returns the fresh user row.
 * Existing row: a soft-deleted user starts over at PENDING/MEMBER (email is UNIQUE, so the row is reused); a pre-registered user
 * whose name was left blank (stored as the email's local part) takes the provider's name on first login.
 */
export async function completeLogin(db, env, profile, now = new Date()) {
  const iso = now.toISOString();
  const photo = safeGooglePhoto(profile.picture);
  const sup = env.superAdminEmails.includes(profile.email);
  const [, , select] = await db.batch([
    db
      .prepare(
        `INSERT INTO users (id, email, name, status, role, provider, provider_user_id, photo_url, approved_at, last_login_at, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?10)
         ON CONFLICT (email) DO UPDATE SET provider = excluded.provider, provider_user_id = excluded.provider_user_id,
           last_login_at = excluded.last_login_at, updated_at = excluded.updated_at, photo_url = excluded.photo_url,
           role = CASE WHEN users.status = 'DELETED' THEN 'MEMBER' ELSE users.role END,
           status = CASE WHEN users.status = 'DELETED' THEN 'PENDING' ELSE users.status END,
           name = CASE WHEN users.last_login_at IS NULL AND users.name = substr(users.email, 1, instr(users.email, '@') - 1) AND ?11 <> '' THEN ?11 ELSE users.name END`,
      )
      .bind(
        randomUUID(), profile.email, profile.name || profile.email,
        sup ? 'APPROVED' : 'PENDING', sup ? 'SUPER_ADMIN' : 'MEMBER',
        profile.provider, profile.providerUserId, photo, sup ? iso : null, iso, profile.name || '',
      ),
    applySuperAdmins(db, env.superAdminEmails, now),
    db.prepare('SELECT * FROM users WHERE email = ?').bind(profile.email),
  ]);
  return select.results[0];
}

/** Handles /login, /pending, /privacy, /auth/*. Returns a Response, or null when the request is not one of these. */
export async function handleAuth(app, request, url) {
  const { env, db, adapters, pages } = app;
  const path = url.pathname;
  const get = request.method === 'GET';
  const secure = env.appOrigin.startsWith('https://');
  const cookieAttrs = { httpOnly: true, secure, sameSite: 'Lax', path: '/' };

  if (get && path === '/login') return sendHtml(200, keepBlocks(pages.loginHtml, ['google'], Object.keys(adapters)).replaceAll('{{origin}}', env.appOrigin));
  if (get && path === '/privacy') return sendHtml(200, pages.privacyHtml);
  if (get && path === '/auth/viewer') return redirect('/restaurants', [serializeCookie(VIEWER_COOKIE, '1', { ...cookieAttrs, maxAge: VIEWER_MAX_AGE })]);
  if (get && path === '/pending') {
    const reason = PENDING_REASONS.includes(url.searchParams.get('reason')) ? url.searchParams.get('reason') : 'pending';
    return sendHtml(200, keepBlocks(pages.pendingHtml, PENDING_REASONS, [reason]));
  }

  const start = get && path.match(/^\/auth\/(google)$/);
  if (start) {
    const provider = start[1];
    if (!adapters[provider]) return null;
    const { state, maxAgeSec } = issueOAuthState(provider, Date.now(), env.appSecret);
    const redirectUri = `${env.appOrigin}/auth/callback/${provider}`;
    return redirect(adapters[provider].buildAuthorizeUrl(provider, redirectUri, state), [
      serializeCookie(STATE_COOKIE, state, { ...cookieAttrs, maxAge: maxAgeSec }),
    ]);
  }

  const cb = get && path.match(/^\/auth\/callback\/(google)$/);
  if (cb) {
    const provider = cb[1];
    if (!adapters[provider]) return null;
    const clearState = serializeCookie(STATE_COOKIE, '', { ...cookieAttrs, maxAge: 0 });
    const state = url.searchParams.get('state') || '';
    const code = url.searchParams.get('code');
    const cookieState = parseCookies(request.headers.get('cookie'))[STATE_COOKIE];
    if (!code || !cookieState || cookieState !== state || !verifyOAuthState(state, provider, Date.now(), env.appSecret)) {
      return redirect('/login', [clearState]);
    }
    let profile;
    try {
      profile = await adapters[provider].exchangeCode(provider, code, `${env.appOrigin}/auth/callback/${provider}`);
    } catch (err) {
      console.warn(`[auth] ${provider} code exchange failed: ${err.message}`);
      return redirect('/login', [clearState]);
    }
    if (!profile.email || !profile.emailVerified) return redirect('/pending?reason=no_email', [clearState]);
    const user = await completeLogin(db, env, profile);
    if (user.status !== 'APPROVED' || isExpiredGuest(user)) {
      return redirect(`/pending?reason=${user.status === 'APPROVED' ? 'expired' : user.status.toLowerCase()}`, [clearState]);
    }
    const { rawToken, maxAgeSec } = await createSession(db, {
      userId: user.id,
      ip: clientIp(request),
      userAgent: request.headers.get('user-agent'),
    });
    return redirect('/restaurants', [
      clearState,
      serializeCookie(SESSION_COOKIE, rawToken, { ...cookieAttrs, maxAge: maxAgeSec }),
      serializeCookie(VIEWER_COOKIE, '', { ...cookieAttrs, maxAge: 0 }),
    ]);
  }

  if (request.method === 'POST' && path === '/auth/logout') {
    if (!assertSameOrigin(request, env.appOrigin)) {
      return new Response('Forbidden', { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    const user = await currentUser(app, request);
    if (user?.session_id) await revokeSession(db, user.session_id);
    return redirect('/login', [serializeCookie(SESSION_COOKIE, '', { ...cookieAttrs, maxAge: 0 }), serializeCookie(VIEWER_COOKIE, '', { ...cookieAttrs, maxAge: 0 })]);
  }

  return null;
}
