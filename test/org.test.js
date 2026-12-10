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
