import { test } from 'node:test';
import assert from 'node:assert/strict';
import { issueOAuthState, verifyOAuthState } from '../src/auth/oauth-state.js';
import { FakeOAuthAdapter } from '../src/auth/oauth.js';
import { createSession, loadUserBySessionToken, purgeExpiredSessions, revokeSession } from '../src/auth/session.js';
import { d1 } from './d1.js';
import { addUser, makeDb, startApp } from './helpers.js';

const SECRET = 's'.repeat(40);

test('state: valid, wrong provider, tampered, expired, wrong secret', () => {
  const now = Date.now();
  const { state } = issueOAuthState('google', now, SECRET);
  assert.ok(verifyOAuthState(state, 'google', now, SECRET));
  assert.ok(!verifyOAuthState(state, 'fake', now, SECRET));
  assert.ok(!verifyOAuthState(state.slice(0, -2) + 'xx', 'google', now, SECRET));
  assert.ok(!verifyOAuthState(state, 'google', now + 11 * 60 * 1000, SECRET));
  assert.ok(!verifyOAuthState(state, 'google', now, 'other'.repeat(10)));
});

test('callback rejects forged state and missing state cookie', async (t) => {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'member@example.com' });
  const forged = await app.get('/auth/callback/fake?code=member@example.com&state=fake.n.9999999999.sig', 'llm_oauth_state=fake.n.9999999999.sig');
  assert.equal(forged.status, 302);
  assert.equal(forged.headers.get('location'), '/login');
  assert.equal(app.cookieOf(forged, 'llm_session'), undefined);

  const start = await app.get('/auth/fake?email=member@example.com');
  const noCookie = await app.get(new URL(start.headers.get('location')).pathname + new URL(start.headers.get('location')).search);
  assert.equal(noCookie.headers.get('location'), '/login');
  assert.equal(app.cookieOf(noCookie, 'llm_session'), undefined);
});

test('seeded user is approved at first login; session works', async (t) => {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'member@example.com' });
  const { res, session } = await app.login('Member@Example.com');
  assert.equal(res.headers.get('location'), '/');
  assert.ok(session);
  assert.match(res.headers.getSetCookie().join('\n'), /llm_session=[^;]+; Max-Age=2592000; Path=\/; HttpOnly; SameSite=Lax/);
  const user = app.db.prepare(`SELECT provider, last_login_at FROM users WHERE email = 'member@example.com'`).get();
  assert.equal(user.provider, 'fake');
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
  const fake = new FakeOAuthAdapter();
  const unverified = {
    buildAuthorizeUrl: fake.buildAuthorizeUrl,
    exchangeCode: async () => ({ provider: 'google', providerUserId: '1', email: 'k@example.com', emailVerified: false, name: 'k' }),
  };
  const app = await startApp({ adapters: { google: unverified } });
  t.after(app.close);
  const { res, session } = await app.login('k@example.com', 'google');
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
  assert.equal((await app.get('/', session)).headers.get('location'), '/login');
});

test('login page renders only enabled providers', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const html = await (await app.get('/login')).text();
  assert.match(html, /개발용 로그인\(Fake\)/);
  assert.doesNotMatch(html, /href="\/auth\/google"|간편 로그인/);
  assert.equal((await app.get('/auth/google')).status, 404);
});

test('login page with Google: "간편 로그인" label, icon + "Google" button with an accessible name, no old hint', async (t) => {
  const app = await startApp({ envOverrides: { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' } });
  t.after(app.close);
  const html = await (await app.get('/login')).text();
  assert.match(html, /간편 로그인/);
  assert.match(html, /<a class="btn btn-google" href="\/auth\/google" aria-label="Google 계정으로 로그인">\s*<svg[^>]*aria-hidden="true"[\s\S]*?<\/svg>\s*Google\s*<\/a>/);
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
