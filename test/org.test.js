// 부서·팀 관리 RPC (policy 2.3, design 2.1·6).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addUser, startApp } from './helpers.js';

async function setup(t) {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'admin@example.com', role: 'ADMIN' });
  const member = addUser(app.db, { email: 'member@example.com' });
  const s = { admin: (await app.login('admin@example.com')).session, member: (await app.login('member@example.com')).session };
  const call = async (who, name, ...args) => (await app.rpc(name, args, s[who])).json();
  return { app, call, member };
}

test('schema: foreign keys enforced for users → departments/teams and teams → departments', async (t) => {
  const { app } = await setup(t);
  assert.throws(() => app.db.prepare('INSERT INTO teams (department_id, name) VALUES (999, ?)').run('x'), /FOREIGN KEY/);
  assert.throws(() => app.db.prepare(`UPDATE users SET department_id = 999 WHERE email = 'member@example.com'`).run(), /FOREIGN KEY/);
});

test('department and team CRUD, validation, MEMBER refused', async (t) => {
  const { call } = await setup(t);
  assert.equal((await call('member', 'apiAdminListOrg')).success, false);
  assert.equal((await call('member', 'apiAdminSaveDepartment', { name: 'x' })).success, false);
  const a = (await call('admin', 'apiAdminSaveDepartment', { name: ' 가본부 ' })).data;
  assert.equal(a.name, '가본부');
  assert.equal((await call('admin', 'apiAdminSaveDepartment', { name: '가본부' })).message, '이미 있는 부서 이름입니다.');
  assert.equal((await call('admin', 'apiAdminSaveDepartment', { name: 'a/b' })).message, '부서·팀 이름에는 / 를 쓸 수 없습니다.');
  assert.equal((await call('admin', 'apiAdminSaveDepartment', { name: ' ' })).message, '이름을 입력해주세요.');
  assert.equal((await call('admin', 'apiAdminSaveDepartment', { name: 'x'.repeat(51) })).success, false);
  const team = (await call('admin', 'apiAdminSaveTeam', { department_id: a.id, name: '웹' })).data;
  assert.equal((await call('admin', 'apiAdminSaveTeam', { department_id: a.id, name: '웹' })).message, '이 부서에 이미 있는 팀 이름입니다.');
  assert.equal((await call('admin', 'apiAdminSaveTeam', { id: team.id, name: '앱' })).data.name, '앱');
  assert.equal((await call('admin', 'apiAdminSaveDepartment', { id: a.id, name: '가부문' })).data.name, '가부문');
  const list = (await call('admin', 'apiAdminListOrg')).data;
  assert.deepEqual(list.map((d) => [d.name, d.member_count, d.teams.map((x) => x.name)]), [['가부문', 0, ['앱']]]);
});

test('rename shows up in the joined string of apiGetAllUsers; move swaps order', async (t) => {
  const { call, member } = await setup(t);
  const a = (await call('admin', 'apiAdminSaveDepartment', { name: '가' })).data;
  const b = (await call('admin', 'apiAdminSaveDepartment', { name: '나' })).data;
  const team = (await call('admin', 'apiAdminSaveTeam', { department_id: b.id, name: '팀1' })).data;
  await call('admin', 'apiAdminUpdateUser', member.id, { name: 'm', department_id: b.id, team_id: team.id });
  const dept = async () => (await call('admin', 'apiGetAllUsers')).data.find((u) => u.email === 'member@example.com');
  assert.deepEqual([(await dept()).department, (await dept()).deptOrder], ['나/팀1', 2]);
  await call('admin', 'apiAdminSaveDepartment', { id: b.id, name: '다' });
  await call('admin', 'apiAdminSaveTeam', { id: team.id, name: '팀2' });
  assert.equal((await dept()).department, '다/팀2');
  assert.ok((await call('admin', 'apiAdminMoveDepartment', b.id, 'up')).success);
  assert.deepEqual((await call('admin', 'apiAdminListOrg')).data.map((d) => d.name), ['다', '가']);
  assert.equal((await dept()).deptOrder, 1);
  assert.equal((await call('admin', 'apiAdminMoveDepartment', b.id, 'up')).message, '더 옮길 수 없습니다.');
  assert.equal((await call('admin', 'apiAdminMoveDepartment', a.id, 'down')).message, '더 옮길 수 없습니다.');
});

test('delete refused while members belong; empty teams go with their department; soft-deleted users do not block', async (t) => {
  const { app, call, member } = await setup(t);
  const a = (await call('admin', 'apiAdminSaveDepartment', { name: '가' })).data;
  const team = (await call('admin', 'apiAdminSaveTeam', { department_id: a.id, name: '팀' })).data;
  const empty = (await call('admin', 'apiAdminSaveTeam', { department_id: a.id, name: '빈팀' })).data;
  await call('admin', 'apiAdminUpdateUser', member.id, { name: 'm', department_id: a.id, team_id: team.id });
  assert.equal((await call('admin', 'apiAdminDeleteTeam', team.id)).message, '소속 인원 1명을 먼저 다른 팀으로 옮기세요.');
  assert.equal((await call('admin', 'apiAdminDeleteDepartment', a.id)).message, '소속 인원 1명을 먼저 다른 부서로 옮기세요.');
  assert.ok((await call('admin', 'apiAdminDeleteTeam', empty.id)).success);
  // Soft-deleted member: no longer counted; the link is cleared on delete so the FK does not block it.
  assert.ok((await call('admin', 'apiAdminDeleteUser', member.id)).success);
  assert.ok((await call('admin', 'apiAdminDeleteDepartment', a.id)).success);
  assert.deepEqual((await call('admin', 'apiAdminListOrg')).data, []);
  assert.deepEqual({ ...app.db.prepare(`SELECT department_id, team_id FROM users WHERE email = 'member@example.com'`).get() }, { department_id: null, team_id: null });
});

test('개발 조직: user isDev = department.is_dev OR team.is_dev; save RPCs take booleans only', async (t) => {
  const { app, call } = await setup(t);
  const devDept = (await call('admin', 'apiAdminSaveDepartment', { name: '개발', is_dev: true })).data;
  const plain = (await call('admin', 'apiAdminSaveDepartment', { name: '사업' })).data;
  const devTeam = (await call('admin', 'apiAdminSaveTeam', { department_id: plain.id, name: '플랫폼', is_dev: true })).data;
  const plainTeam = (await call('admin', 'apiAdminSaveTeam', { department_id: plain.id, name: '영업' })).data;
  const bothTeam = (await call('admin', 'apiAdminSaveTeam', { department_id: devDept.id, name: '웹', is_dev: true })).data;
  const inDev = (await call('admin', 'apiAdminSaveTeam', { department_id: devDept.id, name: '앱' })).data;
  const place = (email, department_id, team_id) => {
    addUser(app.db, { email });
    app.db.prepare('UPDATE users SET department_id = ?, team_id = ? WHERE email = ?').run(department_id, team_id, email);
  };
  place('dept-only@example.com', devDept.id, inDev.id); // department flagged, team not → dev (inherited)
  place('dept-noteam@example.com', devDept.id, null); // dev department, no team → dev
  place('team-only@example.com', plain.id, devTeam.id); // team flagged only → dev
  place('both@example.com', devDept.id, bothTeam.id);
  place('neither@example.com', plain.id, plainTeam.id);
  place('plain-noteam@example.com', plain.id, null);
  addUser(app.db, { email: 'guest@example.com', role: 'GUEST' }); // unassigned → non-dev
  const isDev = Object.fromEntries((await call('admin', 'apiGetAllUsers')).data.map((u) => [u.email.split('@')[0], u.isDev]));
  assert.deepEqual(isDev, {
    'dept-only': true, 'dept-noteam': true, 'team-only': true, both: true,
    neither: false, 'plain-noteam': false, guest: false, member: false, admin: false,
  });

  const list = (await call('admin', 'apiAdminListOrg')).data;
  assert.deepEqual(list.map((d) => [d.name, d.is_dev, d.teams.map((x) => [x.name, x.is_dev])]), [
    ['개발', true, [['앱', false], ['웹', true]]],
    ['사업', false, [['영업', false], ['플랫폼', true]]],
  ]);
  for (const bad of ['1', 1, 'true', null]) {
    assert.equal((await call('admin', 'apiAdminSaveDepartment', { id: plain.id, name: '사업', is_dev: bad })).message, '개발 조직 값이 올바르지 않습니다.');
    assert.equal((await call('admin', 'apiAdminSaveTeam', { id: plainTeam.id, name: '영업', is_dev: bad })).message, '개발 조직 값이 올바르지 않습니다.');
  }
  assert.equal((await call('member', 'apiAdminSaveDepartment', { id: plain.id, name: '사업', is_dev: true })).success, false);
  assert.equal((await call('member', 'apiAdminSaveTeam', { id: plainTeam.id, name: '영업', is_dev: true })).success, false);
  // Rename without is_dev keeps the flag; explicit false clears it.
  await call('admin', 'apiAdminSaveDepartment', { id: devDept.id, name: '개발2' });
  await call('admin', 'apiAdminSaveTeam', { id: devTeam.id, name: '플랫폼2', is_dev: false });
  const after = (await call('admin', 'apiAdminListOrg')).data;
  assert.equal(after.find((d) => d.id === devDept.id).is_dev, true);
  assert.equal(after.find((d) => d.id === plain.id).teams.find((x) => x.id === devTeam.id).is_dev, false);
  assert.equal(app.db.prepare('SELECT is_dev FROM departments WHERE id = ?').get(plain.id).is_dev, 0);
});
