import { test } from 'node:test';
import assert from 'node:assert/strict';
import { issueOAuthState, verifyOAuthState } from '../src/auth/oauth-state.js';
import { createSession, loadUserBySessionToken, purgeExpiredSessions, revokeSession } from '../src/auth/session.js';
import { d1 } from './d1.js';
import { addUser, makeDb, startApp, testGoogleAdapter } from './helpers.js';

const SECRET = 's'.repeat(40);

test('state: valid, wrong provider, tampered, expired, wrong secret', () => {
  const now = Date.now();
  const { state } = issueOAuthState('google', now, SECRET);
  assert.ok(verifyOAuthState(state, 'google', now, SECRET));
  assert.ok(!verifyOAuthState(state, 'other', now, SECRET));
  assert.ok(!verifyOAuthState(state.slice(0, -2) + 'xx', 'google', now, SECRET));
  assert.ok(!verifyOAuthState(state, 'google', now + 11 * 60 * 1000, SECRET));
  assert.ok(!verifyOAuthState(state, 'google', now, 'other'.repeat(10)));
});

test('callback rejects forged state and missing state cookie', async (t) => {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'member@example.com' });
  const forged = await app.get('/auth/callback/google?code=member@example.com&state=google.n.9999999999.sig', 'llm_oauth_state=google.n.9999999999.sig');
  assert.equal(forged.status, 302);
  assert.equal(forged.headers.get('location'), '/login');
  assert.equal(app.cookieOf(forged, 'llm_session'), undefined);

  const noCookie = await app.get((await app.beginLogin()).callbackPath('member@example.com'));
  assert.equal(noCookie.headers.get('location'), '/login');
  assert.equal(app.cookieOf(noCookie, 'llm_session'), undefined);
});

test('seeded user is approved at first login; session works', async (t) => {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'member@example.com' });
  const { res, session } = await app.login('Member@Example.com');
  assert.equal(res.headers.get('location'), '/restaurants');
  assert.ok(session);
  assert.match(res.headers.getSetCookie().join('\n'), /llm_session=[^;]+; Max-Age=2592000; Path=\/; HttpOnly; SameSite=Lax/);
  const user = app.db.prepare(`SELECT provider, last_login_at FROM users WHERE email = 'member@example.com'`).get();
  assert.equal(user.provider, 'google');
  assert.ok(user.last_login_at);
  const hash = app.db.prepare('SELECT token_hash FROM sessions').get().token_hash;
  assert.notEqual(hash, session.split('=')[1]);
});

test('unknown email becomes PENDING without a session', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const { res, session } = await app.login('stranger@example.com');
  assert.equal(res.headers.get('location'), '/pending?reason=pending');
  assert.equal(session, undefined);
  const u = app.db.prepare(`SELECT status, role, department_id FROM users WHERE email = 'stranger@example.com'`).get();
  assert.deepEqual({ ...u }, { status: 'PENDING', role: 'MEMBER', department_id: null });
  const page = await (await app.get('/pending?reason=pending')).text();
  assert.match(page, /관리자 승인 대기 중입니다/);
  assert.doesNotMatch(page, /가입이 거절되었습니다/);
});

test('rejected and disabled users get the matching pending page', async (t) => {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'r@example.com', status: 'REJECTED' });
  addUser(app.db, { email: 'd@example.com', status: 'DISABLED' });
  assert.equal((await app.login('r@example.com')).res.headers.get('location'), '/pending?reason=rejected');
  assert.equal((await app.login('d@example.com')).res.headers.get('location'), '/pending?reason=disabled');
});

test('unverified email is refused', async (t) => {
  const app = await startApp({ adapters: { google: testGoogleAdapter(() => ({ emailVerified: false })) } });
  t.after(app.close);
  const { res, session } = await app.login('k@example.com');
  assert.equal(res.headers.get('location'), '/pending?reason=no_email');
  assert.equal(session, undefined);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 0);
});

test('SUPER_ADMIN_EMAILS bootstrap: new user, pending user; unlisted SUPER_ADMIN is kept (grant only)', async (t) => {
  const db = makeDb();
  addUser(db, { email: 'waiting@example.com', status: 'PENDING' });
  addUser(db, { email: 'old@example.com', role: 'SUPER_ADMIN' });
  const app = await startApp({ db, envOverrides: { SUPER_ADMIN_EMAILS: 'Boss@example.com,waiting@example.com' } });
  t.after(app.close);
  const { session } = await app.login('boss@example.com');
  assert.ok(session);
  const role = (e) => ({ ...db.prepare('SELECT role, status FROM users WHERE email = ?').get(e) });
  assert.deepEqual(role('boss@example.com'), { role: 'SUPER_ADMIN', status: 'APPROVED' });
  assert.deepEqual(role('waiting@example.com'), { role: 'SUPER_ADMIN', status: 'APPROVED' });
  assert.deepEqual(role('old@example.com'), { role: 'SUPER_ADMIN', status: 'APPROVED' });
});

test('disabling a user revokes their sessions', async (t) => {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'admin@example.com', role: 'ADMIN' });
  const target = addUser(app.db, { email: 'member@example.com' });
  const admin = (await app.login('admin@example.com')).session;
  const member = (await app.login('member@example.com')).session;
  assert.equal((await app.rpc('apiGetCurrentUser', [], member)).status, 200);
  const res = await (await app.rpc('apiAdminSetUserStatus', [target.id, 'DISABLED'], admin)).json();
  assert.equal(res.success, true);
  assert.equal(res.data.status, 'DISABLED');
  assert.equal((await app.rpc('apiGetCurrentUser', [], member)).status, 401);
  assert.ok(app.db.prepare('SELECT revoked_at FROM sessions WHERE user_id = ?').get(target.id).revoked_at);
});

test('logout: form post revokes session and redirects to /login', async (t) => {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'member@example.com' });
  const { session } = await app.login('member@example.com');
  const res = await app.fetch(`/auth/logout`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: session, origin: app.env.appOrigin, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: '',
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/login');
  assert.match(res.headers.getSetCookie().join(), /llm_session=; Max-Age=0/);
  assert.equal((await app.get('/restaurants', session)).headers.get('location'), '/login');
});

test('no development login: only Google on the login page, /auth/fake and its callback are 404', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const html = await (await app.get('/login')).text();
  assert.match(html, /formaction="\/auth\/google"/);
  assert.doesNotMatch(html, /fake|개발용 로그인|<input/i); // 폼은 로그인·둘러보기 POST 하나뿐, 입력칸 없음
  assert.equal((await app.get('/auth/fake?email=member%40example.com')).status, 404);
  assert.equal((await app.get('/auth/callback/fake?code=member%40example.com&state=x')).status, 404);
});

test('login page with Google: "간편 로그인" label, icon + "Google" button with an accessible name, no old hint', async (t) => {
  const app = await startApp({ envOverrides: { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' } });
  t.after(app.close);
  const html = await (await app.get('/login')).text();
  assert.match(html, /간편 로그인/);
  assert.match(html, /<button type="submit" formaction="\/auth\/google" class="btn btn-google" aria-label="Google 계정으로 로그인">\s*<svg[^>]*aria-hidden="true"[\s\S]*?<\/svg>\s*Google\s*<\/button>/);
  assert.doesNotMatch(html, /멤버 로그인|회사 Google 계정 사용/);
});

test('purgeExpiredSessions (also run on login) deletes expired and revoked sessions, keeps valid ones', async () => {
  const raw = makeDb();
  const db = d1(raw);
  const user = addUser(raw, { email: 'p@example.com' });
  const t0 = new Date('2026-01-01T00:00:00Z');
  const day = 24 * 60 * 60 * 1000;
  const stale = await createSession(db, { userId: user.id, now: t0 }); // sliding 7d expired by t0+10d
  const revoked = await createSession(db, { userId: user.id, now: new Date(t0.getTime() + 9 * day) });
  const valid = await createSession(db, { userId: user.id, now: new Date(t0.getTime() + 9 * day) });
  const now = new Date(t0.getTime() + 10 * day);
  await revokeSession(db, (await loadUserBySessionToken(db, revoked.rawToken, now)).session_id, now);

  // createSession runs the cleanup batch (design-v3 4.4), so logging in at t0+9d already removed the stale session.
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 2);
  assert.equal(await purgeExpiredSessions(db, now), 1);
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 1);
  assert.ok(await loadUserBySessionToken(db, valid.rawToken, now));
  assert.equal(await loadUserBySessionToken(db, stale.rawToken, now), null);
});

test('Turnstile on: login page carries the widget; entry POST needs a token Cloudflare accepts; GET and cross-site POST refused', async (t) => {
  const app = await startApp({ envOverrides: { TURNSTILE_SITE_KEY: 'site-key-1', TURNSTILE_SECRET_KEY: 'secret-1' } });
  t.after(app.close);
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), secret: init.body.get('secret'), response: init.body.get('response') });
    return Response.json({ success: init.body.get('response') === 'good' });
  };
  t.after(() => (globalThis.fetch = realFetch));

  const page = await (await app.get('/login')).text();
  assert.match(page, /data-sitekey="site-key-1"/);
  assert.match(page, /challenges\.cloudflare\.com\/turnstile/);
  assert.equal((await app.get('/auth/viewer')).headers.get('location'), '/login'); // 옛 GET 링크
  assert.equal((await app.get('/auth/google')).headers.get('location'), '/login');

  for (const path of ['/auth/viewer', '/auth/google']) {
    const none = await app.submit(path);
    assert.equal(none.headers.get('location'), '/login?check=failed', path);
    assert.equal(app.cookieOf(none, 'llm_viewer'), undefined);
    assert.equal((await app.submit(path, 'bad')).headers.get('location'), '/login?check=failed', path);
  }
  const ok = await app.submit('/auth/viewer', 'good');
  assert.equal(ok.headers.get('location'), '/restaurants');
  assert.ok(app.cookieOf(ok, 'llm_viewer'));
  assert.match((await app.submit('/auth/google', 'good')).headers.get('location'), /^https:\/\//); // Google 로 보냄(테스트 어댑터 주소)
  assert.ok(calls.every((c) => c.url.includes('turnstile/v0/siteverify') && c.secret === 'secret-1'));

  const cross = await app.fetch('/auth/viewer', { method: 'POST', headers: { origin: 'https://evil.example' }, body: new FormData() });
  assert.equal(cross.status, 403);
});

test('Turnstile off (no keys): no widget on the login page, entry POST works without a token', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const page = await (await app.get('/login')).text();
  assert.doesNotMatch(page, /cf-turnstile|turnstile\/v0/);
  assert.match(page, /formaction="\/auth\/viewer"/);
  assert.equal((await app.submit('/auth/viewer')).headers.get('location'), '/restaurants');
});
