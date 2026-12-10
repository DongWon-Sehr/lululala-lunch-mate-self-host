import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { safeGooglePhoto } from '../avatar.js';
import { tx } from '../db.js';
import { parseCookies, serializeCookie } from './cookies.js';
import { issueOAuthState, verifyOAuthState } from './oauth-state.js';
import { applySuperAdmins, createSession, isExpiredGuest, loadUserBySessionToken, revokeSession } from './session.js';

export const SESSION_COOKIE = 'llm_session';
const STATE_COOKIE = 'llm_oauth_state';
const PENDING_REASONS = ['pending', 'rejected', 'disabled', 'no_email', 'expired'];

// Keeps only the <!--key-->...<!--/key--> blocks whose key is in `keep`.
export const keepBlocks = (html, keys, keep) =>
  keys.reduce(
    (out, k) => out.replace(new RegExp(`<!--${k}-->([\\s\\S]*?)<!--/${k}-->`, 'g'), keep.includes(k) ? '$1' : ''),
    html,
  );

export function assertSameOrigin(req, appOrigin) {
  const origin = req.headers.origin;
  if (origin) return origin.replace(/\/$/, '') === appOrigin;
  const referer = req.headers.referer;
  if (!referer) return false;
  try {
    return new URL(referer).origin === appOrigin;
  } catch {
    return false;
  }
}

const PRIVATE_PEER = /^(::ffff:)?(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)|^::1$|^f[cd]/i;

/** Behind Caddy the socket peer is the proxy, so use the last X-Forwarded-For hop, but only when the peer is private (a public client could forge it). */
export function clientIp(req) {
  const peer = req.socket.remoteAddress ?? null;
  const xff = req.headers['x-forwarded-for'];
  if (!peer || !xff || !PRIVATE_PEER.test(peer)) return peer;
  return xff.split(',').at(-1).trim() || peer;
}

export function currentUser(app, req) {
  return loadUserBySessionToken(app.db, parseCookies(req.headers.cookie)[SESSION_COOKIE]);
}

const redirect = (res, location, cookies = []) => {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', 'Set-Cookie': cookies });
  res.end();
};

const FAVICON_LINKS =
  '<link rel="icon" type="image/svg+xml" href="/assets/favicon.svg" />\n' +
  '<link rel="icon" type="image/png" sizes="32x32" href="/assets/favicon-32.png" />\n' +
  '<link rel="apple-touch-icon" href="/assets/apple-touch-icon.png" />\n';

/** Every HTML page goes through here, so the favicon links are added once for all of them. */
export const sendHtml = (res, status, html, extraHeaders = {}) => {
  // Anti-clickjacking: no one may frame our pages. Iframes the app itself embeds are unaffected.
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "frame-ancestors 'none'",
    ...extraHeaders,
  });
  res.end(html.replace('</head>', FAVICON_LINKS + '</head>'));
};

/** Find-or-create by verified email (design 4.3 step 4). Returns the fresh user row. */
export function completeLogin(db, env, profile, now = new Date()) {
  const iso = now.toISOString();
  const photo = safeGooglePhoto(profile.picture);
  return tx(db, () => {
    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(profile.email);
    if (existing) {
      // A pre-registered user whose name was left blank (stored as the email's local part) takes the provider's name on first login.
      db.prepare(
        // A soft-deleted user starts over at PENDING/MEMBER (the email is UNIQUE, so the row is reused).
        `UPDATE users SET provider = ?, provider_user_id = ?, last_login_at = ?, updated_at = ?, photo_url = ?,
           role = CASE WHEN status = 'DELETED' THEN 'MEMBER' ELSE role END,
           status = CASE WHEN status = 'DELETED' THEN 'PENDING' ELSE status END,
           name = CASE WHEN last_login_at IS NULL AND name = substr(email, 1, instr(email, '@') - 1) AND ? <> '' THEN ? ELSE name END
         WHERE id = ?`,
      ).run(profile.provider, profile.providerUserId, iso, iso, photo, profile.name || '', profile.name || '', existing.id);
    } else {
      const sup = env.superAdminEmails.includes(profile.email);
      db.prepare(
        `INSERT INTO users (id, email, name, status, role, provider, provider_user_id, photo_url, approved_at, last_login_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        randomUUID(), profile.email, profile.name || profile.email,
        sup ? 'APPROVED' : 'PENDING', sup ? 'SUPER_ADMIN' : 'MEMBER',
        profile.provider, profile.providerUserId, photo, sup ? iso : null, iso, iso, iso,
      );
    }
    applySuperAdmins(db, env.superAdminEmails, now);
    return db.prepare('SELECT * FROM users WHERE email = ?').get(profile.email);
  });
}

/** Handles /login, /pending, /privacy, /auth/*. Returns true when the request was handled. */
export async function handleAuth(app, req, res, url) {
  const { env, db, adapters, webDir } = app;
  const path = url.pathname;
  const secure = env.appOrigin.startsWith('https://');
  const cookieAttrs = { httpOnly: true, secure, sameSite: 'Lax', path: '/' };

  if (req.method === 'GET' && path === '/login') {
    const html = readFileSync(join(webDir, 'login.html'), 'utf8');
    sendHtml(res, 200, keepBlocks(html, ['google', 'fake'], Object.keys(adapters)));
    return true;
  }

  if (req.method === 'GET' && path === '/privacy') {
    sendHtml(res, 200, readFileSync(join(webDir, 'privacy.html'), 'utf8'));
    return true;
  }

  if (req.method === 'GET' && path === '/pending') {
    const reason = PENDING_REASONS.includes(url.searchParams.get('reason')) ? url.searchParams.get('reason') : 'pending';
    sendHtml(res, 200, keepBlocks(readFileSync(join(webDir, 'pending.html'), 'utf8'), PENDING_REASONS, [reason]));
    return true;
  }

  const start = req.method === 'GET' && path.match(/^\/auth\/(google|fake)$/);
  if (start) {
    const provider = start[1];
    if (!adapters[provider]) return false;
    const { state, maxAgeSec } = issueOAuthState(provider, Date.now(), env.appSecret);
    const redirectUri = `${env.appOrigin}/auth/callback/${provider}`;
    redirect(res, adapters[provider].buildAuthorizeUrl(provider, redirectUri, state, url.searchParams.get('email') || ''), [
      serializeCookie(STATE_COOKIE, state, { ...cookieAttrs, maxAge: maxAgeSec }),
    ]);
    return true;
  }

  const cb = req.method === 'GET' && path.match(/^\/auth\/callback\/(google|fake)$/);
  if (cb) {
    const provider = cb[1];
    if (!adapters[provider]) return false;
    const clearState = serializeCookie(STATE_COOKIE, '', { ...cookieAttrs, maxAge: 0 });
    const state = url.searchParams.get('state') || '';
    const code = url.searchParams.get('code');
    const cookieState = parseCookies(req.headers.cookie)[STATE_COOKIE];
    if (!code || !cookieState || cookieState !== state || !verifyOAuthState(state, provider, Date.now(), env.appSecret)) {
      redirect(res, '/login', [clearState]);
      return true;
    }
    let profile;
    try {
      profile = await adapters[provider].exchangeCode(provider, code, `${env.appOrigin}/auth/callback/${provider}`);
    } catch (err) {
      console.warn(`[auth] ${provider} code exchange failed: ${err.message}`);
      redirect(res, '/login', [clearState]);
      return true;
    }
    if (!profile.email || !profile.emailVerified) {
      redirect(res, '/pending?reason=no_email', [clearState]);
      return true;
    }
    const user = completeLogin(db, env, profile);
    if (user.status !== 'APPROVED' || isExpiredGuest(user)) {
      redirect(res, `/pending?reason=${user.status === 'APPROVED' ? 'expired' : user.status.toLowerCase()}`, [clearState]);
      return true;
    }
    const { rawToken, maxAgeSec } = createSession(db, {
      userId: user.id,
      ip: clientIp(req),
      userAgent: req.headers['user-agent'] ?? null,
    });
    redirect(res, '/', [clearState, serializeCookie(SESSION_COOKIE, rawToken, { ...cookieAttrs, maxAge: maxAgeSec })]);
    return true;
  }

  if (req.method === 'POST' && path === '/auth/logout') {
    if (!assertSameOrigin(req, env.appOrigin)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Forbidden');
      return true;
    }
    req.resume();
    const user = currentUser(app, req);
    if (user) revokeSession(db, user.session_id);
    redirect(res, '/login', [serializeCookie(SESSION_COOKIE, '', { ...cookieAttrs, maxAge: 0 })]);
    return true;
  }

  return false;
}
