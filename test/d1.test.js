// What the D1 move changed (design-v3 4.3, 4.4, 6.4, 10): UPSERT login, batch atomicity, request-time cleanup, refusals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { completeLogin } from '../src/auth/routes.js';
import { createSession, hashSessionToken, loadUserBySessionToken } from '../src/auth/session.js';
import { loadEnv } from '../src/env.js';
import { d1 } from './d1.js';
import { addUser, makeDb, startApp } from './helpers.js';

const DAY = 24 * 60 * 60 * 1000;

test('completeLogin UPSERT: new, existing, DELETED, pre-registered name, SUPER_ADMIN (new and existing)', async () => {
  const raw = makeDb();
  const db = d1(raw);
  const env = loadEnv({ APP_SECRET: 's', GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret', SUPER_ADMIN_EMAILS: 'boss@example.com,late@example.com' });
  const login = (email, name = 'G Name') => completeLogin(db, env, { provider: 'google', providerUserId: `sub-${email}`, email, name });

  const fresh = await login('new@example.com');
  assert.deepEqual([fresh.status, fresh.role, fresh.name, fresh.provider_user_id], ['PENDING', 'MEMBER', 'G Name', 'sub-new@example.com']);
  const again = await login('new@example.com', 'Other');
  assert.deepEqual([again.id, again.name], [fresh.id, 'G Name']); // same row, name kept

  addUser(raw, { email: 'pre@example.com', name: 'pre', role: 'ADMIN' }); // pre-registered with the email's local part
  assert.deepEqual([(await login('pre@example.com')).name, (await login('pre@example.com', 'Late')).name], ['G Name', 'G Name']);
  assert.equal((await login('pre@example.com')).role, 'ADMIN');

  const gone = addUser(raw, { email: 'gone@example.com', role: 'ADMIN' });
  raw.prepare(`UPDATE users SET status = 'DELETED' WHERE id = ?`).run(gone.id);
  const back = await login('gone@example.com');
  assert.deepEqual([back.id, back.status, back.role], [gone.id, 'PENDING', 'MEMBER']);

  assert.deepEqual([(await login('boss@example.com')).status, (await login('boss@example.com')).role], ['APPROVED', 'SUPER_ADMIN']);
  addUser(raw, { email: 'late@example.com', status: 'PENDING' });
  const late = await login('late@example.com');
  assert.deepEqual([late.status, late.role], ['APPROVED', 'SUPER_ADMIN']);
});

test('D1 shim: batch is all-or-nothing, undefined binds are refused like D1', async () => {
  const raw = makeDb();
  const db = d1(raw);
  await assert.rejects(
    db.batch([
      db.prepare('INSERT INTO departments (name, sort_order) VALUES (?, 1)').bind('가'),
      db.prepare('INSERT INTO teams (department_id, name) VALUES (?, ?)').bind(999, '없는 부서'), // foreign key fails
    ]),
    /FOREIGN KEY/,
  );
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM departments').get().n, 0);
  assert.throws(() => db.prepare('SELECT ?').bind(undefined), /D1_TYPE_ERROR/);
  assert.deepEqual(await db.prepare('SELECT ?1 AS a, ?1 AS b, ?2 AS c').bind(1, 2).first(), { a: 1, b: 1, c: 2 });
});

test('sliding renewal also disables expired guests and deletes dead sessions (no daily timer)', async () => {
  const raw = makeDb();
  const db = d1(raw);
  const member = addUser(raw, { email: 'm@example.com' });
  const guest = addUser(raw, { email: 'g@example.com', role: 'GUEST' });
  raw.prepare('UPDATE users SET expires_on = ? WHERE id = ?').run('2026-01-05', guest.id);
  const t0 = new Date('2026-01-01T00:00:00Z');
  const mine = await createSession(db, { userId: member.id, now: t0 });
  await createSession(db, { userId: guest.id, now: t0 });
  const dead = await createSession(db, { userId: member.id, now: t0 });
  raw.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(t0.toISOString(), hashSessionToken(dead.rawToken));
  // Three days later the member's session is renewed (more than a day gained) → cleanup runs in the same request.
  assert.ok(await loadUserBySessionToken(db, mine.rawToken, new Date(t0.getTime() + 3 * DAY)));
  assert.equal(raw.prepare('SELECT status FROM users WHERE id = ?').get(guest.id).status, 'APPROVED'); // 01-04 KST: not yet past
  assert.ok(await loadUserBySessionToken(db, mine.rawToken, new Date(t0.getTime() + 6 * DAY)));
  assert.equal(raw.prepare('SELECT status FROM users WHERE id = ?').get(guest.id).status, 'DISABLED');
  assert.deepEqual(raw.prepare('SELECT user_id FROM sessions').all().map((r) => r.user_id), [member.id]); // guest's (revoked) and the expired one gone
});

test('refusals leave the database untouched (unknown ids, higher rank, self, env-listed, MEMBER)', async (t) => {
  const app = await startApp({ envOverrides: { SUPER_ADMIN_EMAILS: 'env@example.com' } });
  t.after(app.close);
  const sup = addUser(app.db, { email: 'sup@example.com', role: 'SUPER_ADMIN' });
  const admin = addUser(app.db, { email: 'admin@example.com', role: 'ADMIN' });
  const envSup = addUser(app.db, { email: 'env@example.com', role: 'SUPER_ADMIN' });
  addUser(app.db, { email: 'member@example.com' });
  const s = { admin: (await app.login('admin@example.com')).session, member: (await app.login('member@example.com')).session };
  const snapshot = () => JSON.stringify(app.db.prepare('SELECT * FROM users ORDER BY id').all()) + JSON.stringify(app.db.prepare('SELECT * FROM departments').all());
  const before = snapshot();
  const call = async (who, name, ...args) => (await app.rpc(name, args, s[who])).json();
  const refused = [
    ['admin', 'apiAdminSetUserStatus', 'nope', 'DISABLED'],
    ['admin', 'apiAdminSetUserRole', 'nope', 'MEMBER'],
    ['admin', 'apiAdminDeleteUser', 'nope'],
    ['admin', 'apiAdminUpdateUser', 'nope', { name: 'x', department_name: '새부서' }],
    ['admin', 'apiAdminSetUserStatus', sup.id, 'DISABLED'],
    ['admin', 'apiAdminSetUserRole', sup.id, 'MEMBER'],
    ['admin', 'apiAdminDeleteUser', sup.id],
    ['admin', 'apiAdminUpdateUser', sup.id, { name: 'x', department_name: '새부서' }],
    ['admin', 'apiAdminSetUserStatus', admin.id, 'DISABLED'],
    ['admin', 'apiAdminDeleteUser', envSup.id],
    ['admin', 'apiAdminSetUserRole', admin.id, 'SUPER_ADMIN'],
    ['admin', 'apiAdminPreapproveUser', { email: 'member@example.com', department_name: '새부서' }],
    ['member', 'apiAdminSaveDepartment', { name: '새부서' }],
    ['member', 'apiAdminSetUserRole', admin.id, 'MEMBER'],
    ['member', 'apiAdminDeleteUser', admin.id],
  ];
  for (const [who, name, ...args] of refused) assert.equal((await call(who, name, ...args)).success, false, `${who} ${name} ${args[0]}`);
  assert.equal(snapshot(), before);
});
