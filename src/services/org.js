// 부서(departments)·팀(teams) 관리와 사용자 연결 (design 2.1·6, policy 2.3).
import { nowIso, tx } from '../db.js';
import { fail, ok } from './util.js';

const MAX_LEN = 50;

/** Columns that turn users.department_id / team_id into names; use as `SELECT u.*, ${ORG_COLUMNS} FROM users u ${ORG_JOIN}`. */
// is_dev: the user counts as a developer when their department or their team is flagged (policy 2.3).
export const ORG_COLUMNS = 'd.name AS dept_name, t.name AS team_name, d.sort_order AS dept_order, (COALESCE(d.is_dev, 0) OR COALESCE(t.is_dev, 0)) AS is_dev';
export const ORG_JOIN = 'LEFT JOIN departments d ON d.id = u.department_id LEFT JOIN teams t ON t.id = u.team_id';

/** Legacy views group and show one `부서/팀` string. Unassigned: 'Guest' for guests, else 'Not Assigned' (as before). */
export const joinDept = (u) =>
  u.dept_name ? (u.team_name ? `${u.dept_name}/${u.team_name}` : u.dept_name) : u.role === 'GUEST' ? 'Guest' : 'Not Assigned';

/** Validates a department/team name; returns { name } or { error }. `/` joins the two in joinDept, so it cannot be inside. */
export function readOrgName(value) {
  const name = String(value ?? '').trim();
  if (!name) return { error: '이름을 입력해주세요.' };
  if (name.length > MAX_LEN) return { error: `이름은 ${MAX_LEN}자 이하로 입력해주세요.` };
  if (name.includes('/')) return { error: '부서·팀 이름에는 / 를 쓸 수 없습니다.' };
  return { name };
}

/** Optional is_dev from a form: undefined = keep; otherwise only true/false. Returns { value } (0/1/undefined) or { error }. */
function readIsDev(v) {
  if (v === undefined) return { value: undefined };
  if (v !== true && v !== false) return { error: '개발 조직 값이 올바르지 않습니다.' };
  return { value: v ? 1 : 0 };
}

const nextSortOrder = (db) => db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM departments').get().n;

/** Finds or creates a department by name (new ones go last). Caller validates the name. */
export function ensureDepartment(db, name) {
  const found = db.prepare('SELECT id FROM departments WHERE name = ?').get(name);
  if (found) return found.id;
  return Number(db.prepare('INSERT INTO departments (name, sort_order) VALUES (?, ?)').run(name, nextSortOrder(db)).lastInsertRowid);
}

export function ensureTeam(db, departmentId, name) {
  const found = db.prepare('SELECT id FROM teams WHERE department_id = ? AND name = ?').get(departmentId, name);
  if (found) return found.id;
  return Number(db.prepare('INSERT INTO teams (department_id, name) VALUES (?, ?)').run(departmentId, name).lastInsertRowid);
}

/**
 * Org fields of a user form → { departmentId, teamId } or { error }. Ids win; otherwise a name picks an existing row or
 * creates one (the combobox "새로 추가"). Call inside a transaction. The team must belong to the chosen department.
 */
export function resolveOrg(db, input = {}) {
  let departmentId = null;
  if (input.department_id != null && input.department_id !== '') {
    const d = db.prepare('SELECT id FROM departments WHERE id = ?').get(Number(input.department_id));
    if (!d) return { error: '없는 부서입니다.' };
    departmentId = d.id;
  } else if (String(input.department_name ?? '').trim()) {
    const { name, error } = readOrgName(input.department_name);
    if (error) return { error };
    departmentId = ensureDepartment(db, name);
  }
  let teamId = null;
  if (input.team_id != null && input.team_id !== '') {
    const t = db.prepare('SELECT id, department_id FROM teams WHERE id = ?').get(Number(input.team_id));
    if (!t) return { error: '없는 팀입니다.' };
    if (t.department_id !== departmentId) return { error: '팀은 선택한 부서에 속해야 합니다.' };
    teamId = t.id;
  } else if (String(input.team_name ?? '').trim()) {
    if (departmentId == null) return { error: '팀을 정하려면 부서를 먼저 정하세요.' };
    const { name, error } = readOrgName(input.team_name);
    if (error) return { error };
    teamId = ensureTeam(db, departmentId, name);
  }
  return { departmentId, teamId };
}

// Members = users not soft-deleted. DELETED rows keep no org link that blocks deletion (cleared on delete).
const memberCount = (db, column, id) =>
  db.prepare(`SELECT COUNT(*) AS n FROM users WHERE ${column} = ? AND status <> 'DELETED'`).get(id).n;

export function apiAdminListOrg({ db }) {
  const counts = (column) =>
    Object.fromEntries(db.prepare(`SELECT ${column} AS id, COUNT(*) AS n FROM users WHERE status <> 'DELETED' AND ${column} IS NOT NULL GROUP BY ${column}`).all().map((r) => [r.id, r.n]));
  const deptCounts = counts('department_id');
  const teamCounts = counts('team_id');
  const teams = db.prepare('SELECT id, department_id, name, is_dev FROM teams ORDER BY name').all();
  const list = db.prepare('SELECT id, name, sort_order, is_dev FROM departments ORDER BY sort_order, id').all().map((d) => ({
    id: d.id,
    name: d.name,
    sort_order: d.sort_order,
    is_dev: d.is_dev === 1,
    member_count: deptCounts[d.id] || 0,
    teams: teams.filter((t) => t.department_id === d.id).map((t) => ({ id: t.id, name: t.name, is_dev: t.is_dev === 1, member_count: teamCounts[t.id] || 0 })),
  }));
  return ok(list, '조회 완료');
}

export function apiAdminSaveDepartment({ db }, input = {}) {
  const { name, error } = readOrgName(input?.name);
  if (error) return fail(error);
  const dev = readIsDev(input.is_dev);
  if (dev.error) return fail(dev.error);
  const dup = db.prepare('SELECT id FROM departments WHERE name = ?').get(name);
  if (dup && dup.id !== Number(input.id)) return fail('이미 있는 부서 이름입니다.');
  if (input.id != null) {
    const r = db.prepare('UPDATE departments SET name = ?, is_dev = COALESCE(?, is_dev) WHERE id = ?').run(name, dev.value ?? null, Number(input.id));
    if (r.changes === 0) return fail('없는 부서입니다.');
    return ok({ id: Number(input.id), name }, '부서를 저장했습니다.');
  }
  const id = ensureDepartment(db, name);
  if (dev.value) db.prepare('UPDATE departments SET is_dev = 1 WHERE id = ?').run(id);
  return ok({ id, name }, '부서를 추가했습니다.');
}

export function apiAdminSaveTeam({ db }, input = {}) {
  const { name, error } = readOrgName(input?.name);
  if (error) return fail(error);
  const dev = readIsDev(input.is_dev);
  if (dev.error) return fail(dev.error);
  if (input.id != null) {
    const team = db.prepare('SELECT id, department_id FROM teams WHERE id = ?').get(Number(input.id));
    if (!team) return fail('없는 팀입니다.');
    const dup = db.prepare('SELECT id FROM teams WHERE department_id = ? AND name = ?').get(team.department_id, name);
    if (dup && dup.id !== team.id) return fail('이 부서에 이미 있는 팀 이름입니다.');
    db.prepare('UPDATE teams SET name = ?, is_dev = COALESCE(?, is_dev) WHERE id = ?').run(name, dev.value ?? null, team.id);
    return ok({ id: team.id, department_id: team.department_id, name }, '팀을 저장했습니다.');
  }
  const dept = db.prepare('SELECT id FROM departments WHERE id = ?').get(Number(input.department_id));
  if (!dept) return fail('없는 부서입니다.');
  if (db.prepare('SELECT 1 FROM teams WHERE department_id = ? AND name = ?').get(dept.id, name)) return fail('이 부서에 이미 있는 팀 이름입니다.');
  const id = ensureTeam(db, dept.id, name);
  if (dev.value) db.prepare('UPDATE teams SET is_dev = 1 WHERE id = ?').run(id);
  return ok({ id, department_id: dept.id, name }, '팀을 추가했습니다.');
}

/** Swaps sort_order with the neighbour above ('up') or below ('down'). */
export function apiAdminMoveDepartment({ db }, id, direction) {
  const list = db.prepare('SELECT id, sort_order FROM departments ORDER BY sort_order, id').all();
  const i = list.findIndex((d) => d.id === Number(id));
  if (i < 0) return fail('없는 부서입니다.');
  const j = direction === 'up' ? i - 1 : direction === 'down' ? i + 1 : -1;
  if (j < 0 || j >= list.length) return fail('더 옮길 수 없습니다.');
  tx(db, () => {
    // Renumber so equal sort_order values (if any) cannot make the swap a no-op.
    const order = list.map((d) => d.id);
    [order[i], order[j]] = [order[j], order[i]];
    order.forEach((dId, k) => db.prepare('UPDATE departments SET sort_order = ? WHERE id = ?').run(k + 1, dId));
  });
  return ok(null, '순서를 바꿨습니다.');
}

/** Refused while a non-deleted user belongs to it. Its (then empty) teams go with it. */
export function apiAdminDeleteDepartment({ db }, id) {
  const dept = db.prepare('SELECT id FROM departments WHERE id = ?').get(Number(id));
  if (!dept) return fail('없는 부서입니다.');
  const n = memberCount(db, 'department_id', dept.id);
  if (n > 0) return fail(`소속 인원 ${n}명을 먼저 다른 부서로 옮기세요.`);
  tx(db, () => {
    db.prepare(`UPDATE users SET department_id = NULL, team_id = NULL, updated_at = ? WHERE department_id = ? AND status = 'DELETED'`).run(nowIso(), dept.id);
    db.prepare('DELETE FROM teams WHERE department_id = ?').run(dept.id);
    db.prepare('DELETE FROM departments WHERE id = ?').run(dept.id);
  });
  return ok(null, '부서를 삭제했습니다.');
}

export function apiAdminDeleteTeam({ db }, id) {
  const team = db.prepare('SELECT id FROM teams WHERE id = ?').get(Number(id));
  if (!team) return fail('없는 팀입니다.');
  const n = memberCount(db, 'team_id', team.id);
  if (n > 0) return fail(`소속 인원 ${n}명을 먼저 다른 팀으로 옮기세요.`);
  tx(db, () => {
    db.prepare(`UPDATE users SET team_id = NULL, updated_at = ? WHERE team_id = ? AND status = 'DELETED'`).run(nowIso(), team.id);
    db.prepare('DELETE FROM teams WHERE id = ?').run(team.id);
  });
  return ok(null, '팀을 삭제했습니다.');
}
