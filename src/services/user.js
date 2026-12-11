import { avatarSvg, photoUrlOf } from '../avatar.js';
import { hasRole } from '../auth/session.js';
import { ORG_COLUMNS, ORG_JOIN, isRosterHidden, joinDept } from './org.js';
import { fail, ok } from './util.js';

export async function apiGetCurrentUser({ db, user }) {
  if (user.viewer) return ok({ email: '', profileUrl: '', isAdmin: false, role: 'VIEWER', name: '', department: '', dept: null, team: null, rosterHidden: true }, null);
  const org = (await db.prepare(`SELECT ${ORG_COLUMNS} FROM users u ${ORG_JOIN} WHERE u.id = ?`).bind(user.id).first()) || {};
  const u = { ...user, ...org };
  return ok(
    { email: user.email, profileUrl: photoUrlOf(user), isAdmin: hasRole(user, 'ADMIN'), role: user.role, name: user.name, department: joinDept(u), dept: org.dept_name ?? null, team: org.team_name ?? null, rosterHidden: isRosterHidden(user) },
    null,
  );
}

/** The signed-in user renames themselves (no userId argument, so nobody else's row can be reached). */
export async function apiUpdateMyProfile({ db, user }, input) {
  // Control characters (incl. newlines) are dropped before trimming.
  const name = String(input?.name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!name) return fail('이름을 입력해주세요.');
  if (name.length > 50) return fail('이름은 50자 이하로 입력해주세요.');
  await db.prepare('UPDATE users SET name = ?, updated_at = ? WHERE id = ?').bind(name, new Date().toISOString(), user.id).run();
  return ok({ name }, '이름이 변경되었습니다.');
}

export async function apiGetAllUsers({ db, user }) {
  if (isRosterHidden(user)) return ok([], '부서가 지정된 사람만 명단을 볼 수 있습니다.');
  const count = async (table) =>
    Object.fromEntries(
      (await db.prepare(`SELECT user_email AS e, COUNT(*) AS n FROM ${table} WHERE enabled = 1 GROUP BY user_email`).all()).results.map((r) => [r.e, r.n]),
    );
  const reviews = await count('review');
  const likes = await count('likes');
  const users = (
    await db
      .prepare(`SELECT u.id, u.name, u.email, u.role, u.photo_url, ${ORG_COLUMNS} FROM users u ${ORG_JOIN} WHERE u.status = 'APPROVED' AND u.department_id IS NOT NULL ORDER BY u.role = 'GUEST', u.email`)
      .all()
  ).results.map((u) => ({
    name: u.name,
    email: u.email,
    thumbnailPhotoUrl: photoUrlOf(u),
    department: joinDept(u),
    deptOrder: u.dept_order ?? null, // 누구랑 먹지? 부서 그룹 순서(departments.sort_order)
    teamOrder: u.team_order ?? null, // 같은 부서 안 팀 순서(teams.sort_order)
    isDev: u.is_dev === 1, // 부서 또는 팀이 개발 조직(누구랑 먹지? 개발/비개발 골고루 섞기)
    isGuest: u.role === 'GUEST',
    reviewCount: reviews[u.email] || 0,
    likeCount: likes[u.email] || 0,
  }));
  return ok(users, `총 ${users.length}명의 사용자 조회 완료`);
}

// Result-image capture inlines photos as data URIs. Google photos are not fetched server-side (no outbound
// fetch of user-supplied URLs), so the capture uses the user's default avatar instead.
export async function apiGetUserPhotoDataUri({ db }, email) {
  const u = await db.prepare('SELECT id FROM users WHERE email = ?').bind(String(email ?? '').trim().toLowerCase()).first();
  if (!u) return fail('No photo');
  return ok(`data:image/svg+xml;base64,${Buffer.from(avatarSvg(u.id)).toString('base64')}`, null);
}
export const apiGetImageDataUri = () => fail('No photo');
