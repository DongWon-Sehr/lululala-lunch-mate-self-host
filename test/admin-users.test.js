import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applySuperAdmins, createSession, disableExpiredGuests, isExpiredGuest, loadUserBySessionToken, todayKst } from '../src/auth/session.js';
import { addRestaurant, addUser, startApp } from './helpers.js';

const DAY = 24 * 60 * 60 * 1000;
const kstDate = (offsetDays) => todayKst(new Date(Date.now() + offsetDays * DAY));

async function setup(t, envOverrides = {}) {
  const app = await startApp({ envOverrides: { SUPER_ADMIN_EMAILS: 'env@example.com', ...envOverrides } });
  t.after(app.close);
  const u = {
    sup: addUser(app.db, { email: 'sup@example.com', role: 'SUPER_ADMIN' }),
    admin: addUser(app.db, { email: 'admin@example.com', role: 'ADMIN' }),
    admin2: addUser(app.db, { email: 'admin2@example.com', role: 'ADMIN' }),
    member: addUser(app.db, { email: 'member@example.com' }),
    env: addUser(app.db, { email: 'env@example.com', role: 'SUPER_ADMIN' }),
  };
  const s = {};
  for (const who of ['sup', 'admin', 'member']) s[who] = (await app.login(`${who}@example.com`)).session;
  const call = async (who, name, ...args) => (await app.rpc(name, args, s[who])).json();
  const row = (email) => app.db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  return { app, u, s, call, row };
}

test('rank rule: ADMIN cannot touch SUPER_ADMIN or grant it; may manage ADMIN and MEMBER', async (t) => {
  const { u, call, row } = await setup(t);
  for (const [name, args] of [
    ['apiAdminSetUserRole', [u.sup.id, 'MEMBER']],
    ['apiAdminSetUserStatus', [u.sup.id, 'DISABLED']],
    ['apiAdminDeleteUser', [u.sup.id]],
  ]) assert.equal((await call('admin', name, ...args)).message, '상위 역할의 사용자는 변경할 수 없습니다.', name);
  assert.equal((await call('admin', 'apiAdminSetUserRole', u.member.id, 'SUPER_ADMIN')).message, '본인보다 높은 역할은 부여할 수 없습니다.');
  assert.equal((await call('admin', 'apiAdminSetUserRole', u.member.id, 'ADMIN')).data.role, 'ADMIN');
  assert.equal((await call('admin', 'apiAdminSetUserRole', u.admin2.id, 'MEMBER')).data.role, 'MEMBER');
  assert.equal((await call('admin', 'apiAdminSetUserStatus', u.admin2.id, 'DISABLED')).success, true);
  assert.equal(row('admin2@example.com').status, 'DISABLED');
});

test('SUPER_ADMIN grants and demotes SUPER_ADMIN; self and env-listed users are refused', async (t) => {
  const { u, call, row } = await setup(t);
  assert.equal((await call('sup', 'apiAdminSetUserRole', u.admin.id, 'SUPER_ADMIN')).data.role, 'SUPER_ADMIN');
  assert.equal((await call('sup', 'apiAdminSetUserRole', u.admin.id, 'ADMIN')).data.role, 'ADMIN');
  for (const name of ['apiAdminSetUserRole', 'apiAdminSetUserStatus', 'apiAdminDeleteUser']) {
    assert.equal((await call('sup', name, u.sup.id, name === 'apiAdminSetUserRole' ? 'MEMBER' : 'DISABLED')).message, '본인 계정은 변경할 수 없습니다.', name);
    assert.equal((await call('sup', name, u.env.id, name === 'apiAdminSetUserRole' ? 'MEMBER' : 'DISABLED')).message, '환경 설정으로 지정된 최고 관리자는 변경할 수 없습니다.', name);
  }
  assert.equal(row('env@example.com').role, 'SUPER_ADMIN');
});

test('manageable / editable flags and actor role', async (t) => {
  const { call } = await setup(t);
  const list = Object.fromEntries((await call('admin', 'apiAdminListUsers')).data.map((r) => [r.email, r]));
  assert.deepEqual(
    Object.fromEntries(Object.entries(list).map(([e, r]) => [e, [r.manageable, r.editable]])),
    {
      'sup@example.com': [false, false],
      'admin@example.com': [false, true],
      'admin2@example.com': [true, true],
      'member@example.com': [true, true],
      'env@example.com': [false, false],
    },
  );
  assert.equal((await call('admin', 'apiGetCurrentUser')).data.role, 'ADMIN');
});

test('app-granted SUPER_ADMIN survives applySuperAdmins (grant only)', async (t) => {
  const { app, u, call, row } = await setup(t);
  await call('sup', 'apiAdminSetUserRole', u.admin.id, 'SUPER_ADMIN');
  await applySuperAdmins(app.d1, app.env.superAdminEmails).run();
  assert.equal(row('admin@example.com').role, 'SUPER_ADMIN');
});

test('profile edit: self allowed, rank applies, validation', async (t) => {
  const { u, call } = await setup(t);
  assert.equal((await call('admin', 'apiAdminUpdateUser', u.admin.id, { name: ' 나 ', department: '개발' })).data.name, '나');
  assert.equal((await call('admin', 'apiAdminUpdateUser', u.sup.id, { name: 'x', department: 'y' })).success, false);
  assert.equal((await call('admin', 'apiAdminUpdateUser', u.member.id, { name: ' ', department: 'y' })).message, '이름을 입력해주세요.');
  assert.equal((await call('admin', 'apiAdminUpdateUser', u.member.id, { name: 'x'.repeat(51), department: 'y' })).success, false);
});

test('soft delete: sessions end, records and names kept, re-login returns the same row as PENDING', async (t) => {
  const { app, u, s, call, row } = await setup(t);
  const rid = addRestaurant(app.db, { created_by: 'member@example.com' });
  await call('member', 'apiAddReview', { restaurant_id: rid, rate: 5, user_name: '닉', comment: 'c' });
  await call('member', 'apiToggleLike', rid);
  await call('admin', 'apiSaveExcludedEmails', ['member@example.com']);
  app.db.prepare('UPDATE users SET approved_by = ? WHERE id = ?').run(u.member.id, u.admin2.id);

  assert.equal((await call('admin', 'apiAdminDeleteUser', u.member.id)).success, true);
  const r = row('member@example.com'); // fake login replaced the local-part name with the profile name
  assert.deepEqual([r.status, r.name, r.provider_user_id, r.last_login_at], ['DELETED', 'member@example.com', null, null]);
  assert.equal((await app.rpc('apiGetCurrentUser', [], s.member)).status, 401);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM review WHERE user_email = ?').get('member@example.com').n, 1);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM likes WHERE user_email = ?').get('member@example.com').n, 1);
  assert.equal(app.db.prepare('SELECT created_by FROM restaurant WHERE id = ?').get(rid).created_by, 'member@example.com');
  assert.equal(row('admin2@example.com').approved_by, u.member.id);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM excluded').get().n, 0);
  // Listed as a read-only DELETED row (admin table "삭제 포함"); management RPCs still treat it as gone.
  const listed = (await call('admin', 'apiAdminListUsers')).data.find((x) => x.email === 'member@example.com');
  assert.deepEqual([listed.status, listed.name, listed.manageable, listed.editable], ['DELETED', 'member@example.com', false, false]);
  assert.equal((await call('admin', 'apiAdminSetUserStatus', u.member.id, 'APPROVED')).message, '사용자를 찾을 수 없습니다.');
  assert.ok(!(await call('admin', 'apiGetAllUsers')).data.some((x) => x.email === 'member@example.com'));
  assert.equal((await call('admin', 'apiAdminDeleteUser', u.member.id)).message, '사용자를 찾을 수 없습니다.');

  const hof = (await call('admin', 'apiGetHallOfFame')).data.users.find((x) => x.email === 'member@example.com');
  assert.deepEqual([hof.name, hof.inactive, hof.isGuest], ['member@example.com', true, false]);

  const again = await app.login('member@example.com');
  assert.equal(again.res.headers.get('location'), '/pending?reason=pending');
  assert.deepEqual([row('member@example.com').id, row('member@example.com').status, row('member@example.com').role], [u.member.id, 'PENDING', 'MEMBER']);
});

test('hall of fame: guests ranked, disabled users keep name, unknown emails get none', async (t) => {
  const { app, call } = await setup(t);
  addUser(app.db, { email: 'g@example.com', role: 'GUEST' });
  addUser(app.db, { email: 'gone@example.com', status: 'DISABLED' });
  addRestaurant(app.db, { created_by: 'g@example.com' });
  addRestaurant(app.db, { created_by: 'gone@example.com' });
  addRestaurant(app.db, { created_by: 'legacy@example.com' });
  const users = Object.fromEntries((await call('member', 'apiGetHallOfFame')).data.users.map((x) => [x.email, x]));
  assert.deepEqual([users['g@example.com'].isGuest, users['g@example.com'].inactive], [true, false]);
  assert.deepEqual([users['gone@example.com'].name, users['gone@example.com'].inactive], ['gone', true]);
  assert.equal(users['legacy@example.com'].name, undefined);
});

test('pre-approve: first login gets a session at once; duplicates, rank and MEMBER refused; name rule', async (t) => {
  const { app, u, call, row } = await setup(t);
  const pre = await call('admin', 'apiAdminPreapproveUser', { email: ' New@Example.com ', department: '디자인' });
  assert.equal(pre.success, true);
  assert.deepEqual([pre.data.name, pre.data.role, pre.data.status], ['new', 'MEMBER', 'APPROVED']);
  assert.equal(row('new@example.com').approved_by, u.admin.id);
  assert.equal((await call('admin', 'apiAdminPreapproveUser', { email: 'new@example.com' })).message, '이미 등록된 사용자입니다.');
  assert.equal((await call('admin', 'apiAdminPreapproveUser', { email: 'x@example.com', role: 'SUPER_ADMIN' })).message, '본인보다 높은 역할은 부여할 수 없습니다.');
  assert.equal((await call('member', 'apiAdminPreapproveUser', { email: 'y@example.com' })).success, false);

  const adapters = {
    fake: {
      buildAuthorizeUrl: (_p, redirectUri, state, email) => `${redirectUri}?${new URLSearchParams({ code: email, state })}`,
      exchangeCode: async (_p, code) => ({ provider: 'fake', providerUserId: code, email: code, emailVerified: true, name: `Google ${code}` }),
    },
  };
  const app2 = await startApp({ db: app.db, adapters });
  t.after(app2.close);
  assert.ok((await app2.login('new@example.com')).session);
  assert.equal(row('new@example.com').name, 'Google new@example.com');

  await call('admin', 'apiAdminPreapproveUser', { email: 'named@example.com', name: '지정 이름' });
  await app2.login('named@example.com');
  assert.equal(row('named@example.com').name, '지정 이름');
});

test('GUEST end date: required, not past, cleared when role changes; guest approval via form', async (t) => {
  const { app, u, call, row } = await setup(t);
  assert.equal((await call('admin', 'apiAdminSetUserRole', u.member.id, 'GUEST')).message, '게스트는 종료일을 지정해야 합니다.');
  assert.equal((await call('admin', 'apiAdminSetUserRole', u.member.id, 'GUEST', '2026-02-30')).message, '게스트는 종료일을 지정해야 합니다.');
  assert.equal((await call('admin', 'apiAdminSetUserRole', u.member.id, 'GUEST', kstDate(-1))).message, '종료일은 오늘 이후여야 합니다.');
  assert.equal((await call('admin', 'apiAdminSetUserRole', u.member.id, 'MEMBER', kstDate(3))).message, '종료일은 게스트에게만 지정할 수 있습니다.');
  assert.equal((await call('admin', 'apiAdminSetUserRole', u.member.id, 'GUEST', kstDate(0))).data.expires_on, kstDate(0));
  assert.equal((await call('admin', 'apiAdminSetUserRole', u.member.id, 'MEMBER')).data.expires_on, null);
  assert.equal((await call('admin', 'apiAdminPreapproveUser', { email: 'g@example.com', role: 'GUEST' })).message, '게스트는 종료일을 지정해야 합니다.');

  const p = addUser(app.db, { email: 'p@example.com', status: 'PENDING' });
  assert.equal((await call('admin', 'apiAdminSetUserStatus', p.id, 'APPROVED', 'GUEST')).message, '게스트는 종료일을 지정해야 합니다.');
  const ok = (await call('admin', 'apiAdminSetUserStatus', p.id, 'APPROVED', 'GUEST', kstDate(7))).data;
  assert.deepEqual([ok.status, ok.role, ok.expires_on], ['APPROVED', 'GUEST', kstDate(7)]);
  assert.equal(row('p@example.com').approved_by, u.admin.id);
});

test('seed GUEST without end date: set, extend, past refused; preapprove GUEST with date', async (t) => {
  const { app, call, row } = await setup(t);
  const g = addUser(app.db, { email: 'seed@example.com', role: 'GUEST' }); // expires_on NULL, like seeded guests
  assert.equal(row('seed@example.com').expires_on, null);
  assert.equal((await call('admin', 'apiAdminSetUserRole', g.id, 'GUEST', kstDate(-1))).message, '종료일은 오늘 이후여야 합니다.');
  assert.equal((await call('admin', 'apiAdminSetUserRole', g.id, 'GUEST', kstDate(5))).data.expires_on, kstDate(5));
  assert.equal((await call('admin', 'apiAdminSetUserRole', g.id, 'GUEST', kstDate(40))).data.expires_on, kstDate(40));
  assert.deepEqual([row('seed@example.com').role, row('seed@example.com').expires_on], ['GUEST', kstDate(40)]);
  const pre = (await call('admin', 'apiAdminPreapproveUser', { email: 'pg@example.com', role: 'GUEST', expires_on: kstDate(10) })).data;
  assert.deepEqual([pre.status, pre.role, pre.expires_on], ['APPROVED', 'GUEST', kstDate(10)]);
});

test('GUEST expiry: last day valid, next day expired (session, login), daily job disables; extend and re-approve', async (t) => {
  const { app, call, row } = await setup(t);
  const g = addUser(app.db, { email: 'guest@example.com', role: 'GUEST' });
  app.db.prepare('UPDATE users SET expires_on = ? WHERE id = ?').run('2026-03-10', g.id);
  const lastDay = new Date('2026-03-10T14:59:59Z'); // 23:59:59 KST
  const nextDay = new Date('2026-03-10T15:00:00Z'); // 00:00 KST on 03-11
  assert.equal(isExpiredGuest(row('guest@example.com'), lastDay), false);
  assert.equal(isExpiredGuest(row('guest@example.com'), nextDay), true);
  const { rawToken } = await createSession(app.d1, { userId: g.id, now: new Date('2026-03-09T00:00:00Z') });
  assert.ok(await loadUserBySessionToken(app.d1, rawToken, lastDay));
  assert.equal(await loadUserBySessionToken(app.d1, rawToken, nextDay), null);

  // Real clock: 2026-03-10 is already past, so login lands on the expired page.
  assert.equal((await app.login('guest@example.com')).res.headers.get('location'), '/pending?reason=expired');
  assert.equal(await disableExpiredGuests(app.d1, nextDay), 1);
  assert.equal(row('guest@example.com').status, 'DISABLED');
  assert.ok(app.db.prepare('SELECT revoked_at FROM sessions WHERE user_id = ?').get(g.id).revoked_at);

  assert.equal((await call('admin', 'apiAdminSetUserStatus', g.id, 'APPROVED')).message, '종료일은 오늘 이후여야 합니다.');
  const back = (await call('admin', 'apiAdminSetUserStatus', g.id, 'APPROVED', 'GUEST', kstDate(30))).data;
  assert.deepEqual([back.status, back.role, back.expires_on], ['APPROVED', 'GUEST', kstDate(30)]);
  assert.ok((await app.login('guest@example.com')).session);
});

test('re-approval drops ADMIN/SUPER_ADMIN to MEMBER, keeps GUEST role', async (t) => {
  const { app, call } = await setup(t);
  const a = addUser(app.db, { email: 'olda@example.com', role: 'ADMIN', status: 'DISABLED' });
  assert.equal((await call('sup', 'apiAdminSetUserStatus', a.id, 'APPROVED')).data.role, 'MEMBER');
  const s2 = addUser(app.db, { email: 'olds@example.com', role: 'SUPER_ADMIN', status: 'DISABLED' });
  assert.equal((await call('sup', 'apiAdminSetUserStatus', s2.id, 'APPROVED')).data.role, 'MEMBER');
  const keep = addUser(app.db, { email: 'active@example.com', role: 'ADMIN' });
  assert.equal((await call('sup', 'apiAdminSetUserStatus', keep.id, 'APPROVED')).data.role, 'ADMIN');
});

test('profile photos: Google picture stored only from https googleusercontent; avatar fallback and route', async (t) => {
  const { app, s, call, row } = await setup(t);
  const pictures = {
    'p1@example.com': 'https://lh3.googleusercontent.com/a/abc=s96-c',
    'p2@example.com': 'https://evil.example.com/x.png',
    'p3@example.com': 'http://lh3.googleusercontent.com/a/abc',
  };
  const adapters = {
    fake: {
      buildAuthorizeUrl: (_p, redirectUri, state, email) => `${redirectUri}?${new URLSearchParams({ code: email, state })}`,
      exchangeCode: async (_p, code) => ({ provider: 'fake', providerUserId: code, email: code, emailVerified: true, name: code, picture: pictures[code] }),
    },
  };
  const app2 = await startApp({ db: app.db, adapters });
  t.after(app2.close);
  for (const e of Object.keys(pictures)) addUser(app.db, { email: e });
  for (const e of Object.keys(pictures)) await app2.login(e);
  assert.equal(row('p1@example.com').photo_url, pictures['p1@example.com']);
  assert.equal(row('p2@example.com').photo_url, null);
  assert.equal(row('p3@example.com').photo_url, null);

  const all = Object.fromEntries((await call('member', 'apiGetAllUsers')).data.map((u) => [u.email, u.thumbnailPhotoUrl]));
  assert.equal(all['p1@example.com'], pictures['p1@example.com']);
  assert.equal(all['p2@example.com'], `/avatar/${row('p2@example.com').id}.svg`);
  assert.equal((await call('member', 'apiGetCurrentUser')).data.profileUrl, `/avatar/${row('member@example.com').id}.svg`);

  const id = row('p2@example.com').id;
  const res = await app.get(`/avatar/${id}.svg`, s.member);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/svg+xml');
  const svg = await res.text();
  assert.match(svg, /^<svg /);
  assert.equal(await (await app.get(`/avatar/${id}.svg`, s.member)).text(), svg);
  assert.equal((await app.get(`/avatar/${id}.svg`)).status, 401);
  assert.equal((await app.get('/avatar/bad.key.svg', s.member)).status, 404);
  assert.equal((await app.get('/avatar/%3Cx%3E.svg', s.member)).status, 404);

  const uri = (await call('member', 'apiGetUserPhotoDataUri', 'p2@example.com')).data;
  assert.equal(Buffer.from(uri.split(',')[1], 'base64').toString(), svg);
});

test('apiUpdateMyProfile: own name only, validation, kept across later logins', async (t) => {
  const { app, u, call, row } = await setup(t);
  const me = await call('member', 'apiUpdateMyProfile', { name: ' 새\n이름\u0007 ' });
  assert.deepEqual(me.data, { name: '새이름' });
  assert.equal(row('member@example.com').name, '새이름');
  assert.equal((await call('member', 'apiUpdateMyProfile', { name: ' \n ' })).message, '이름을 입력해주세요.');
  assert.equal((await call('member', 'apiUpdateMyProfile', { name: 'x'.repeat(51) })).success, false);
  // A userId-shaped second argument is ignored: only the caller's row changes.
  await call('member', 'apiUpdateMyProfile', { name: '나만' }, u.admin.id);
  assert.notEqual(row('admin@example.com').name, '나만');
  const cur = (await call('member', 'apiGetCurrentUser')).data;
  assert.deepEqual([cur.name, cur.department, cur.role], ['나만', 'Not Assigned', 'MEMBER']);
  await app.login('member@example.com');
  assert.equal(row('member@example.com').name, '나만');
});

test('apiGetAllUsers (누구랑 먹지? 명단): pre-approved user listed at once; disabled and deleted users drop out', async (t) => {
  const { call } = await setup(t);
  const emails = async () => (await call('admin', 'apiGetAllUsers')).data.map((u) => u.email);
  const pre = (await call('admin', 'apiAdminPreapproveUser', { email: 'new@example.com', name: '새사람', department: '본부', team: '팀' })).data;
  assert.ok((await emails()).includes('new@example.com')); // before any login
  assert.ok((await call('admin', 'apiAdminSetUserStatus', pre.id, 'DISABLED')).success);
  assert.ok(!(await emails()).includes('new@example.com'));
  assert.ok((await call('admin', 'apiAdminSetUserStatus', pre.id, 'APPROVED')).success);
  assert.ok((await emails()).includes('new@example.com'));
  assert.ok((await call('admin', 'apiAdminDeleteUser', pre.id)).success);
  assert.ok(!(await emails()).includes('new@example.com'));
});

test('user org fields: ids or names ("새로 추가" in one transaction), joined string for legacy views, team must match', async (t) => {
  const { call, u, row } = await setup(t);
  const made = (await call('admin', 'apiAdminUpdateUser', u.member.id, { name: 'm', department_name: ' 가본부 ', team_name: ' 나 ' })).data;
  assert.deepEqual([made.department, made.dept, made.team], ['가본부/나', '가본부', '나']);
  assert.equal((await call('admin', 'apiGetAllUsers')).data.find((x) => x.email === 'member@example.com').department, '가본부/나');
  assert.equal((await call('member', 'apiGetCurrentUser')).data.department, '가본부/나');
  // Same names again reuse the rows.
  const again = (await call('admin', 'apiAdminUpdateUser', u.admin.id, { name: 'a', department_name: '가본부', team_name: '나' })).data;
  assert.deepEqual([again.department_id, again.team_id], [made.department_id, made.team_id]);
  // A team from another department is refused; nothing is created by a refused call.
  const other = (await call('admin', 'apiAdminSaveDepartment', { name: '다본부' })).data;
  assert.equal((await call('admin', 'apiAdminUpdateUser', u.member.id, { name: 'm', department_id: other.id, team_id: made.team_id })).message, '팀은 선택한 부서에 속해야 합니다.');
  assert.equal((await call('admin', 'apiAdminUpdateUser', u.member.id, { name: 'm', department_name: '새본부', team_name: 'a/b' })).success, false);
  assert.equal((await call('admin', 'apiAdminListOrg')).data.some((d) => d.name === '새본부'), false);
  assert.equal((await call('admin', 'apiAdminUpdateUser', u.member.id, { name: 'm', team_name: '혼자' })).message, '팀을 정하려면 부서를 먼저 정하세요.');
  // Blank: unassigned.
  const blank = (await call('admin', 'apiAdminUpdateUser', u.member.id, { name: 'm' })).data;
  assert.deepEqual([blank.department, blank.dept, blank.team], ['Not Assigned', null, null]);
  assert.equal(row('member@example.com').department_id, null);
  const pre = (await call('admin', 'apiAdminPreapproveUser', { email: 'p2@example.com', department_name: '다본부', team_name: '라' })).data;
  assert.deepEqual([pre.department, pre.department_id], ['다본부/라', other.id]);
});

test('rejected users can be approved again through apiAdminSetUserStatus with the same rules', async (t) => {
  const { app, u, call, row } = await setup(t);
  const rejected = addUser(app.db, { email: 'rej@example.com', status: 'REJECTED' });
  const rejectedAdmin = addUser(app.db, { email: 'rejadmin@example.com', role: 'ADMIN', status: 'REJECTED' });
  const rejectedSup = addUser(app.db, { email: 'rejsup@example.com', role: 'SUPER_ADMIN', status: 'REJECTED' });
  assert.equal((await call('admin', 'apiAdminSetUserStatus', rejected.id, 'APPROVED', 'GUEST', kstDate(7))).data.status, 'APPROVED');
  assert.deepEqual([row('rej@example.com').role, row('rej@example.com').expires_on], ['GUEST', kstDate(7)]);
  assert.equal((await call('admin', 'apiAdminSetUserStatus', rejectedAdmin.id, 'APPROVED')).data.role, 'MEMBER'); // ADMIN+ come back as MEMBER
  assert.equal((await call('admin', 'apiAdminSetUserStatus', rejectedSup.id, 'APPROVED')).message, '상위 역할의 사용자는 변경할 수 없습니다.');
  assert.equal(row('rejsup@example.com').status, 'REJECTED');
  assert.equal((await call('admin', 'apiAdminSetUserStatus', u.admin.id, 'APPROVED')).success, false); // not on oneself
  assert.equal((await call('member', 'apiAdminSetUserStatus', rejected.id, 'APPROVED')).success, false);
});

test('admin user list carries the profile photo: stored Google photo, else the generated avatar', async (t) => {
  const { app, u, call } = await setup(t);
  const photo = 'https://lh3.googleusercontent.com/a/test-photo';
  app.db.prepare('UPDATE users SET photo_url = ? WHERE id = ?').run(photo, u.member.id);
  const list = Object.fromEntries((await call('admin', 'apiAdminListUsers')).data.map((r) => [r.email, r.thumbnailPhotoUrl]));
  assert.equal(list['member@example.com'], photo);
  assert.equal(list['admin2@example.com'], `/avatar/${u.admin2.id}.svg`);
});
