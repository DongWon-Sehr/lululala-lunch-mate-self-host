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
  assert.ok((await call('admin', 'apiAdminReorderDepartments', [b.id, a.id])).success);
  assert.deepEqual((await call('admin', 'apiAdminListOrg')).data.map((d) => d.name), ['다', '가']);
  assert.equal((await dept()).deptOrder, 1);
});

test('reorder departments: only the exact current id set is accepted; refusals leave the DB unchanged', async (t) => {
  const { app, call } = await setup(t);
  const ids = [];
  for (const name of ['가', '나', '다']) ids.push((await call('admin', 'apiAdminSaveDepartment', { name })).data.id);
  const order = () => app.db.prepare('SELECT id FROM departments ORDER BY sort_order, id').all().map((d) => d.id);
  const [a, b, c] = ids;
  for (const bad of [[a, b], [a, b, b], [a, b, c, 999], [a, b, 999], 'x', null]) {
    assert.equal((await call('admin', 'apiAdminReorderDepartments', bad)).message, '부서 목록이 바뀌었습니다. 새로고침 후 다시 시도하세요.', JSON.stringify(bad));
  }
  assert.equal((await call('member', 'apiAdminReorderDepartments', [c, b, a])).success, false);
  assert.deepEqual(order(), [a, b, c]);
  assert.ok((await call('admin', 'apiAdminReorderDepartments', [c, a, b])).success);
  assert.deepEqual(order(), [c, a, b]);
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
  addUser(app.db, { email: 'guest@example.com', role: 'GUEST' }); // 부서 없음 → 명단에 안 나옴
  const isDev = Object.fromEntries((await call('admin', 'apiGetAllUsers')).data.map((u) => [u.email.split('@')[0], u.isDev]));
  assert.deepEqual(isDev, {
    'dept-only': true, 'dept-noteam': true, 'team-only': true, both: true,
    neither: false, 'plain-noteam': false, // guest·member·admin 은 부서가 없어 빠짐
  });
  const adminIsDev = Object.fromEntries((await call('admin', 'apiAdminListUsers')).data.map((u) => [u.email.split('@')[0], u.isDev]));
  assert.deepEqual(adminIsDev, { ...isDev, guest: false, member: false, admin: false }); // 관리자 사용자 표는 부서 없는 사람도 보인다

  const list = (await call('admin', 'apiAdminListOrg')).data;
  assert.deepEqual(list.map((d) => [d.name, d.is_dev, d.teams.map((x) => [x.name, x.is_dev])]), [
    ['개발', true, [['웹', true], ['앱', false]]], // teams in creation order (teams.sort_order)
    ['사업', false, [['플랫폼', true], ['영업', false]]],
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

test('reorder teams inside a department and move a team (members follow); refusals leave the DB unchanged', async (t) => {
  const { app, call, member } = await setup(t);
  const a = (await call('admin', 'apiAdminSaveDepartment', { name: '가' })).data;
  const b = (await call('admin', 'apiAdminSaveDepartment', { name: '나' })).data;
  const team = async (d, name) => (await call('admin', 'apiAdminSaveTeam', { department_id: d.id, name })).data.id;
  const [a1, a2, a3] = [await team(a, '하'), await team(a, '나'), await team(a, '같은')];
  const [b1] = [await team(b, '같은')];
  await call('admin', 'apiAdminUpdateUser', member.id, { name: 'm', department_id: a.id, team_id: a2 });
  const snapshot = () => JSON.stringify([app.db.prepare('SELECT id, department_id, sort_order FROM teams ORDER BY id').all(), app.db.prepare('SELECT department_id, team_id FROM users ORDER BY id').all()]);
  const teamsOf = async () => (await call('admin', 'apiAdminListOrg')).data.map((d) => [d.name, d.teams.map((x) => x.id)]);
  assert.deepEqual(await teamsOf(), [['가', [a1, a2, a3]], ['나', [b1]]]); // new teams go last

  assert.ok((await call('admin', 'apiAdminReorderTeams', [{ department_id: a.id, team_ids: [a3, a1, a2] }])).success);
  assert.deepEqual(await teamsOf(), [['가', [a3, a1, a2]], ['나', [b1]]]);

  const before = snapshot();
  const STALE = '팀 목록이 바뀌었습니다. 새로고침 후 다시 시도하세요.';
  for (const bad of [
    [{ department_id: a.id, team_ids: [a3, a1] }], // missing
    [{ department_id: a.id, team_ids: [a3, a1, a2, a2] }], // duplicate
    [{ department_id: a.id, team_ids: [a3, a1, a2, 999] }], // unknown
    [{ department_id: a.id, team_ids: [a3, a1, a2, b1] }], // team of a department not in the call
    [{ department_id: a.id, team_ids: [a3] }, { department_id: b.id, team_ids: [b1, a1, a2] }], // two teams moved
    [{ department_id: a.id, team_ids: [a3, a1, a2] }, { department_id: a.id, team_ids: [] }], // same department twice
    [{ department_id: 999, team_ids: [] }],
    'x', [],
  ]) assert.equal((await call('admin', 'apiAdminReorderTeams', bad)).message, STALE, JSON.stringify(bad));
  // Name clash in the target department: clear refusal.
  assert.equal((await call('admin', 'apiAdminReorderTeams', [{ department_id: a.id, team_ids: [a1, a2] }, { department_id: b.id, team_ids: [b1, a3] }])).message,
    '옮길 부서에 같은 이름의 팀(같은)이 있습니다.');
  assert.equal((await call('member', 'apiAdminReorderTeams', [{ department_id: a.id, team_ids: [a1, a2, a3] }])).success, false);
  assert.equal(snapshot(), before);

  // Move 나(a2, has the member) to department 나 at the front: the member's department follows in the same batch.
  assert.ok((await call('admin', 'apiAdminReorderTeams', [{ department_id: a.id, team_ids: [a3, a1] }, { department_id: b.id, team_ids: [a2, b1] }])).success);
  assert.deepEqual(await teamsOf(), [['가', [a3, a1]], ['나', [a2, b1]]]);
  assert.deepEqual({ ...app.db.prepare('SELECT department_id, team_id FROM users WHERE id = ?').get(member.id) }, { department_id: b.id, team_id: a2 });
  assert.equal((await call('admin', 'apiGetAllUsers')).data.find((u) => u.email === 'member@example.com').department, '나/나');
});

test('migration 0002 numbers existing teams per department in the old screen order (name)', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const fs = await import('node:fs');
  const sql = (f) => fs.readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8');
  const db = new DatabaseSync(':memory:');
  db.exec(sql('0001_init.sql'));
  db.exec("INSERT INTO departments (id, name, sort_order) VALUES (1, '가', 1), (2, '나', 2)");
  db.exec("INSERT INTO teams (id, department_id, name) VALUES (1, 1, '다'), (2, 1, '가'), (3, 2, 'B'), (4, 1, '나'), (5, 2, 'A')");
  db.exec(sql('0002_team_sort_order.sql'));
  assert.deepEqual(db.prepare('SELECT department_id AS d, name, sort_order AS o FROM teams ORDER BY department_id, sort_order').all().map((r) => [r.d, r.name, r.o]),
    [[1, '가', 1], [1, '나', 2], [1, '다', 3], [2, 'A', 1], [2, 'B', 2]]);
});
