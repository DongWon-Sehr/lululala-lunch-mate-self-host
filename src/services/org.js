// 부서(departments)·팀(teams) 관리와 사용자 연결 (design 2.1·6, policy 2.3).
import { nowIso } from '../db.js';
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

// New departments go last. A scalar subquery, not `INSERT … SELECT … FROM departments WHERE NOT EXISTS`: an aggregate yields a
// row even when WHERE filters everything, which would insert a duplicate.
const NEXT_SORT_ORDER = '(SELECT COALESCE(MAX(sort_order), 0) + 1 FROM departments)';

/**
 * Org fields of a user form → { departmentId?, … } plan or { error }. Ids win; otherwise a name picks an existing row or is
 * created (the combobox "새로 추가"). The team must belong to the chosen department. Only reads here (design-v3 6.4 #5·6):
 * nothing is written when validation fails, so there is nothing to roll back. orgWrites() turns the plan into batch statements.
 */
export async function resolveOrg(db, input = {}) {
  const plan = { dept: null, team: null }; // { id } | { name } | null
  let departmentId = null; // existing id (by id or name), for the team check
  if (input.department_id != null && input.department_id !== '') {
    const d = await db.prepare('SELECT id FROM departments WHERE id = ?').bind(Number(input.department_id)).first();
    if (!d) return { error: '없는 부서입니다.' };
    plan.dept = { id: d.id };
    departmentId = d.id;
  } else if (String(input.department_name ?? '').trim()) {
    const { name, error } = readOrgName(input.department_name);
    if (error) return { error };
    plan.dept = { name };
    departmentId = (await db.prepare('SELECT id FROM departments WHERE name = ?').bind(name).first())?.id ?? null;
  }
  if (input.team_id != null && input.team_id !== '') {
    const t = await db.prepare('SELECT id, department_id FROM teams WHERE id = ?').bind(Number(input.team_id)).first();
    if (!t) return { error: '없는 팀입니다.' };
    if (plan.dept == null || t.department_id !== departmentId) return { error: '팀은 선택한 부서에 속해야 합니다.' };
    plan.team = { id: t.id };
  } else if (String(input.team_name ?? '').trim()) {
    if (plan.dept == null) return { error: '팀을 정하려면 부서를 먼저 정하세요.' };
    const { name, error } = readOrgName(input.team_name);
    if (error) return { error };
    plan.team = { name };
  }
  return plan;
}

/**
 * Plan → { statements (find-or-create by name), dept: [sql, args], team: [sql, args] } where dept/team are SQL expressions for
 * users.department_id / team_id. Names are resolved inside the batch, so a department deleted meanwhile fails the whole batch.
 */
export function orgWrites(db, { dept, team }) {
  const d = dept == null ? ['NULL', []] : dept.id != null ? ['?', [dept.id]] : ['(SELECT id FROM departments WHERE name = ?)', [dept.name]];
  const t = team == null ? ['NULL', []] : team.id != null ? ['?', [team.id]] : [`(SELECT id FROM teams WHERE department_id = ${d[0]} AND name = ?)`, [...d[1], team.name]];
  const statements = [];
  if (dept?.name != null) {
    statements.push(
      db.prepare(`INSERT INTO departments (name, sort_order) SELECT ?, ${NEXT_SORT_ORDER} WHERE NOT EXISTS (SELECT 1 FROM departments WHERE name = ?)`).bind(dept.name, dept.name),
    );
  }
  if (team?.name != null) {
    statements.push(
      db
        .prepare(`INSERT INTO teams (department_id, name) SELECT ${d[0]}, ? WHERE NOT EXISTS (SELECT 1 FROM teams WHERE department_id = ${d[0]} AND name = ?)`)
        .bind(...d[1], team.name, ...d[1], team.name),
    );
  }
  return { statements, dept: d, team: t };
}

// Members = users not soft-deleted. DELETED rows keep no org link that blocks deletion (cleared on delete).
const memberCount = async (db, column, id) =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM users WHERE ${column} = ? AND status <> 'DELETED'`).bind(id).first()).n;

export async function apiAdminListOrg({ db }) {
  const all = async (sql) => (await db.prepare(sql).all()).results;
  const counts = async (column) =>
    Object.fromEntries((await all(`SELECT ${column} AS id, COUNT(*) AS n FROM users WHERE status <> 'DELETED' AND ${column} IS NOT NULL GROUP BY ${column}`)).map((r) => [r.id, r.n]));
  const deptCounts = await counts('department_id');
  const teamCounts = await counts('team_id');
  const teams = await all('SELECT id, department_id, name, is_dev FROM teams ORDER BY name');
  const list = (await all('SELECT id, name, sort_order, is_dev FROM departments ORDER BY sort_order, id')).map((d) => ({
    id: d.id,
    name: d.name,
    sort_order: d.sort_order,
    is_dev: d.is_dev === 1,
    member_count: deptCounts[d.id] || 0,
    teams: teams.filter((t) => t.department_id === d.id).map((t) => ({ id: t.id, name: t.name, is_dev: t.is_dev === 1, member_count: teamCounts[t.id] || 0 })),
  }));
  return ok(list, '조회 완료');
}

export async function apiAdminSaveDepartment({ db }, input = {}) {
  const { name, error } = readOrgName(input?.name);
  if (error) return fail(error);
  const dev = readIsDev(input.is_dev);
  if (dev.error) return fail(dev.error);
  const dup = await db.prepare('SELECT id FROM departments WHERE name = ?').bind(name).first();
  if (dup && dup.id !== Number(input.id)) return fail('이미 있는 부서 이름입니다.');
  if (input.id != null) {
    const r = await db.prepare('UPDATE departments SET name = ?, is_dev = COALESCE(?, is_dev) WHERE id = ?').bind(name, dev.value ?? null, Number(input.id)).run();
    if (r.meta.changes === 0) return fail('없는 부서입니다.');
    return ok({ id: Number(input.id), name }, '부서를 저장했습니다.');
  }
  const { id } = await db.prepare(`INSERT INTO departments (name, sort_order, is_dev) VALUES (?, ${NEXT_SORT_ORDER}, ?) RETURNING id`).bind(name, dev.value ?? 0).first();
  return ok({ id, name }, '부서를 추가했습니다.');
}

export async function apiAdminSaveTeam({ db }, input = {}) {
  const { name, error } = readOrgName(input?.name);
  if (error) return fail(error);
  const dev = readIsDev(input.is_dev);
  if (dev.error) return fail(dev.error);
  if (input.id != null) {
    const team = await db.prepare('SELECT id, department_id FROM teams WHERE id = ?').bind(Number(input.id)).first();
    if (!team) return fail('없는 팀입니다.');
    const dup = await db.prepare('SELECT id FROM teams WHERE department_id = ? AND name = ?').bind(team.department_id, name).first();
    if (dup && dup.id !== team.id) return fail('이 부서에 이미 있는 팀 이름입니다.');
    await db.prepare('UPDATE teams SET name = ?, is_dev = COALESCE(?, is_dev) WHERE id = ?').bind(name, dev.value ?? null, team.id).run();
    return ok({ id: team.id, department_id: team.department_id, name }, '팀을 저장했습니다.');
  }
  const dept = await db.prepare('SELECT id FROM departments WHERE id = ?').bind(Number(input.department_id)).first();
  if (!dept) return fail('없는 부서입니다.');
  if (await db.prepare('SELECT 1 FROM teams WHERE department_id = ? AND name = ?').bind(dept.id, name).first()) return fail('이 부서에 이미 있는 팀 이름입니다.');
  const { id } = await db.prepare('INSERT INTO teams (department_id, name, is_dev) VALUES (?, ?, ?) RETURNING id').bind(dept.id, name, dev.value ?? 0).first();
  return ok({ id, department_id: dept.id, name }, '팀을 추가했습니다.');
}

/** Swaps sort_order with the neighbour above ('up') or below ('down'). */
export async function apiAdminMoveDepartment({ db }, id, direction) {
  const list = (await db.prepare('SELECT id, sort_order FROM departments ORDER BY sort_order, id').all()).results;
  const i = list.findIndex((d) => d.id === Number(id));
  if (i < 0) return fail('없는 부서입니다.');
  const j = direction === 'up' ? i - 1 : direction === 'down' ? i + 1 : -1;
  if (j < 0 || j >= list.length) return fail('더 옮길 수 없습니다.');
  // Renumber so equal sort_order values (if any) cannot make the swap a no-op. One statement whatever the department count.
  const order = list.map((d) => d.id);
  [order[i], order[j]] = [order[j], order[i]];
  await db
    .prepare('UPDATE departments SET sort_order = (SELECT key + 1 FROM json_each(?1) WHERE value = departments.id) WHERE id IN (SELECT value FROM json_each(?1))')
    .bind(JSON.stringify(order))
    .run();
  return ok(null, '순서를 바꿨습니다.');
}

/** Refused while a non-deleted user belongs to it. Its (then empty) teams go with it. */
export async function apiAdminDeleteDepartment({ db }, id) {
  const dept = await db.prepare('SELECT id FROM departments WHERE id = ?').bind(Number(id)).first();
  if (!dept) return fail('없는 부서입니다.');
  const n = await memberCount(db, 'department_id', dept.id);
  if (n > 0) return fail(`소속 인원 ${n}명을 먼저 다른 부서로 옮기세요.`);
  // Someone assigned between the count and the batch makes the foreign key fail the whole batch (nothing deleted).
  await db.batch([
    db.prepare(`UPDATE users SET department_id = NULL, team_id = NULL, updated_at = ? WHERE department_id = ? AND status = 'DELETED'`).bind(nowIso(), dept.id),
    db.prepare('DELETE FROM teams WHERE department_id = ?').bind(dept.id),
    db.prepare('DELETE FROM departments WHERE id = ?').bind(dept.id),
  ]);
  return ok(null, '부서를 삭제했습니다.');
}

export async function apiAdminDeleteTeam({ db }, id) {
  const team = await db.prepare('SELECT id FROM teams WHERE id = ?').bind(Number(id)).first();
  if (!team) return fail('없는 팀입니다.');
  const n = await memberCount(db, 'team_id', team.id);
  if (n > 0) return fail(`소속 인원 ${n}명을 먼저 다른 팀으로 옮기세요.`);
  await db.batch([
    db.prepare(`UPDATE users SET team_id = NULL, updated_at = ? WHERE team_id = ? AND status = 'DELETED'`).bind(nowIso(), team.id),
    db.prepare('DELETE FROM teams WHERE id = ?').bind(team.id),
  ]);
  return ok(null, '팀을 삭제했습니다.');
}
