import { randomUUID } from 'node:crypto';
import { photoUrlOf } from '../avatar.js';
import { nowIso } from '../db.js';
import { hasRole, isDateString, revokeAllUserSessions, todayKst } from '../auth/session.js';
import { ORG_COLUMNS, ORG_JOIN, isRosterHidden, joinDept, orgWrites, resolveOrg } from './org.js';
import { EMAIL_RE, fail, normEmail, ok } from './util.js';

const STATUSES = ['APPROVED', 'REJECTED', 'DISABLED'];
const ROLES = ['GUEST', 'MEMBER', 'ADMIN', 'SUPER_ADMIN'];
const MAX_LEN = 50;

// trim, lowercase, dedupe; returns { list } or { error }
function normalizeEmails(emails) {
  if (!Array.isArray(emails)) return { error: '유효하지 않은 이메일 목록입니다.' };
  const list = [...new Set(emails.map(normEmail).filter(Boolean))];
  const bad = list.find((e) => !EMAIL_RE.test(e));
  return bad ? { error: `유효하지 않은 이메일입니다: ${bad}` } : { list };
}

/** Why the actor may not change this user's role/status or delete them (policy 2), or null if allowed. */
function manageError({ user, env }, target) {
  if (target.id === user.id) return '본인 계정은 변경할 수 없습니다.';
  if (env.superAdminEmails.includes(target.email)) return '환경 설정으로 지정된 최고 관리자는 변경할 수 없습니다.';
  if (!hasRole(user, target.role)) return '상위 역할의 사용자는 변경할 수 없습니다.';
  return null;
}

// Profile edits (name, department, team) carry no lock-out risk, so self and env-listed users are allowed; rank still applies.
const canEditProfile = ({ user }, target) => hasRole(user, target.role);

/** Validates profile fields; returns { profile } or { error }. */
function readName(value) {
  const name = String(value ?? '').trim();
  if (!name) return { error: '이름을 입력해주세요.' };
  if (name.length > MAX_LEN) return { error: `이름은 ${MAX_LEN}자 이하로 입력해주세요.` };
  return { name };
}

/**
 * Checks a role the actor wants to assign plus its end date; returns { expiresOn } (NULL unless GUEST) or { error }.
 * GUEST always needs a valid date that is today (KST) or later (policy 1.3).
 */
function readRole({ user }, role, expiresOn) {
  if (!ROLES.includes(role)) return { error: '유효하지 않은 역할입니다.' };
  if (!hasRole(user, role)) return { error: '본인보다 높은 역할은 부여할 수 없습니다.' };
  if (role !== 'GUEST') return expiresOn ? { error: '종료일은 게스트에게만 지정할 수 있습니다.' } : { expiresOn: null };
  const d = String(expiresOn ?? '');
  if (!isDateString(d)) return { error: '게스트는 종료일을 지정해야 합니다.' };
  if (d < todayKst()) return { error: '종료일은 오늘 이후여야 합니다.' };
  return { expiresOn: d };
}

const toAdminUser = (ctx, u) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  thumbnailPhotoUrl: photoUrlOf(u),
  department: joinDept(u),
  department_id: u.department_id,
  team_id: u.team_id,
  dept: u.dept_name ?? null,
  team: u.team_name ?? null,
  isDev: u.is_dev === 1, // 모바일 카드의 DEV 배지
  status: u.status,
  role: u.role,
  provider: u.provider,
  last_login_at: u.last_login_at,
  expires_on: u.expires_on,
  created_at: u.created_at,
  // DELETED rows are listed read-only (management RPCs treat them as gone, see getUser).
  manageable: u.status !== 'DELETED' && !manageError(ctx, u),
  editable: u.status !== 'DELETED' && canEditProfile(ctx, u),
});

// Soft-deleted rows only back the Hall of Fame names; management RPCs treat them as gone.
const getUser = (db, id) => db.prepare(`SELECT u.*, ${ORG_COLUMNS} FROM users u ${ORG_JOIN} WHERE u.id = ? AND u.status <> 'DELETED'`).bind(String(id ?? '')).first();

const excludedEmails = async (db) => (await db.prepare('SELECT email FROM excluded ORDER BY rowid').all()).results.map((r) => r.email);

export const apiGetExcludedEmails = async ({ db, user }) => ok(isRosterHidden(user) ? [] : await excludedEmails(db), '조회 완료');

export async function apiSaveExcludedEmails({ db }, emails) {
  const { list, error } = normalizeEmails(emails);
  if (error) return fail(error);
  // Two statements whatever the list length (D1 allows 50 queries per call); json_each keeps the list order for ORDER BY rowid.
  await db.batch([
    db.prepare('DELETE FROM excluded'),
    db
      .prepare('INSERT INTO excluded (id, email, created_at) SELECT value ->> 0, value ->> 1, ? FROM json_each(?) ORDER BY key')
      .bind(nowIso(), JSON.stringify(list.map((e) => [randomUUID(), e]))),
  ]);
  return ok(await excludedEmails(db), '기본 제외 인원이 저장되었습니다.');
}

export async function apiAdminListUsers(ctx) {
  return ok((await ctx.db.prepare(`SELECT u.*, ${ORG_COLUMNS} FROM users u ${ORG_JOIN} ORDER BY u.created_at DESC`).all()).results.map((u) => toAdminUser(ctx, u)), '조회 완료');
}

/**
 * Approving may also set the role (and GUEST end date) in the same step; without a role, re-approval
 * drops a former ADMIN/SUPER_ADMIN to MEMBER and keeps GUEST (policy 1.4).
 */
export async function apiAdminSetUserStatus(ctx, userId, status, role, expiresOn) {
  const { db, user } = ctx;
  if (!STATUSES.includes(status)) return fail('유효하지 않은 상태입니다.');
  const target = await getUser(db, userId);
  if (!target) return fail('사용자를 찾을 수 없습니다.');
  const denied = manageError(ctx, target);
  if (denied) return fail(denied);
  const now = nowIso();
  if (status === 'APPROVED') {
    const reapproved = target.status !== 'APPROVED' && ['ADMIN', 'SUPER_ADMIN'].includes(target.role) ? 'MEMBER' : target.role;
    const newRole = role || reapproved;
    const checked = readRole(ctx, newRole, expiresOn ?? (role ? null : newRole === 'GUEST' ? target.expires_on : null));
    if (checked.error) return fail(checked.error);
    await db
      .prepare(`UPDATE users SET status = ?, role = ?, expires_on = ?, approved_by = ?, approved_at = ?, updated_at = ? WHERE id = ?`)
      .bind(status, newRole, checked.expiresOn, user.id, now, now, target.id)
      .run();
  } else {
    await db.batch([
      db.prepare(`UPDATE users SET status = ?, updated_at = ? WHERE id = ?`).bind(status, now, target.id),
      revokeAllUserSessions(db, target.id),
    ]);
  }
  return ok(toAdminUser(ctx, await getUser(db, target.id)), '사용자 상태가 변경되었습니다.');
}

// Sessions stay valid: loadUserBySessionToken re-reads users.role on every request.
export async function apiAdminSetUserRole(ctx, userId, role, expiresOn) {
  const { db } = ctx;
  const target = await getUser(db, userId);
  if (!target) return fail('사용자를 찾을 수 없습니다.');
  const denied = manageError(ctx, target);
  if (denied) return fail(denied);
  const checked = readRole(ctx, role, expiresOn);
  if (checked.error) return fail(checked.error);
  if (target.status !== 'APPROVED') return fail('승인된 사용자만 역할을 변경할 수 있습니다.');
  await db.prepare('UPDATE users SET role = ?, expires_on = ?, updated_at = ? WHERE id = ?').bind(role, checked.expiresOn, nowIso(), target.id).run();
  return ok(toAdminUser(ctx, await getUser(db, target.id)), '역할이 변경되었습니다.');
}

/**
 * Soft delete: keeps id/email/name/department so reviews, restaurants and the Hall of Fame still show the person;
 * login details are cleared. Reviews, likes and restaurants are not touched (policy 1.4).
 */
export async function apiAdminDeleteUser(ctx, userId) {
  const { db } = ctx;
  const target = await getUser(db, userId);
  if (!target) return fail('사용자를 찾을 수 없습니다.');
  const denied = manageError(ctx, target);
  if (denied) return fail(denied);
  await db.batch([
    db
      .prepare(
        `UPDATE users SET status = 'DELETED', provider_user_id = NULL, slack_id = NULL, photo_url = NULL, approved_by = NULL, approved_at = NULL,
           last_login_at = NULL, expires_on = NULL, updated_at = ? WHERE id = ?`,
      )
      .bind(nowIso(), target.id),
    revokeAllUserSessions(db, target.id),
    db.prepare('DELETE FROM excluded WHERE email = ?').bind(target.email),
  ]);
  return ok({ id: target.id }, '사용자가 삭제되었습니다.');
}

/**
 * Validates the form's org fields (reads only), then runs [find-or-create department/team, write(deptSql, teamSql)] as one batch
 * (design-v3 6.4 #5·6). write gets SQL expressions for department_id/team_id plus their bind values. Returns an error message or null.
 */
async function withOrg(db, input, write) {
  const plan = await resolveOrg(db, input);
  if (plan.error) return plan.error;
  const { statements, dept, team } = orgWrites(db, plan);
  await db.batch([...statements, write(dept, team)]);
  return null;
}

/** fields: { name, department_id?, department_name?, team_id?, team_name? } (design 2.1). */
export async function apiAdminUpdateUser(ctx, userId, fields = {}) {
  const { db } = ctx;
  const target = await getUser(db, userId);
  if (!target) return fail('사용자를 찾을 수 없습니다.');
  if (!canEditProfile(ctx, target)) return fail('상위 역할의 사용자는 변경할 수 없습니다.');
  const { name, error } = readName(fields?.name);
  if (error) return fail(error);
  const orgError = await withOrg(db, fields, ([deptSql, deptArgs], [teamSql, teamArgs]) =>
    db.prepare(`UPDATE users SET name = ?, department_id = ${deptSql}, team_id = ${teamSql}, updated_at = ? WHERE id = ?`).bind(name, ...deptArgs, ...teamArgs, nowIso(), target.id),
  );
  if (orgError) return fail(orgError);
  return ok(toAdminUser(ctx, await getUser(db, target.id)), '사용자 정보가 수정되었습니다.');
}

/** Pre-registers an APPROVED user so their first Google login skips the PENDING step (same as a seeded user). */
export async function apiAdminPreapproveUser(ctx, input = {}) {
  const { db, user } = ctx;
  const email = normEmail(input?.email);
  if (!EMAIL_RE.test(email)) return fail(`유효하지 않은 이메일입니다: ${email}`);
  const role = input.role || 'MEMBER';
  const checked = readRole(ctx, role, input.expires_on);
  if (checked.error) return fail(checked.error);
  // A blank name becomes the email's local part; completeLogin swaps it for the Google name on first login.
  const { name, error } = readName(String(input.name ?? '').trim() || email.split('@')[0]);
  if (error) return fail(error);
  const existing = await db.prepare('SELECT id, status FROM users WHERE email = ?').bind(email).first();
  if (existing && existing.status !== 'DELETED') return fail('이미 등록된 사용자입니다.');
  const now = nowIso();
  const id = existing?.id ?? randomUUID();
  const orgError = await withOrg(db, input, ([deptSql, deptArgs], [teamSql, teamArgs]) =>
    existing
      ? // Revive a soft-deleted row (email is UNIQUE).
        db
          .prepare(
            `UPDATE users SET name = ?, department_id = ${deptSql}, team_id = ${teamSql}, status = 'APPROVED', role = ?, expires_on = ?, approved_by = ?, approved_at = ?, updated_at = ? WHERE id = ?`,
          )
          .bind(name, ...deptArgs, ...teamArgs, role, checked.expiresOn, user.id, now, now, id)
      : db
          .prepare(
            `INSERT INTO users (id, email, name, department_id, team_id, status, role, expires_on, approved_by, approved_at, created_at, updated_at)
             VALUES (?, ?, ?, ${deptSql}, ${teamSql}, 'APPROVED', ?, ?, ?, ?, ?, ?)`,
          )
          .bind(id, email, name, ...deptArgs, ...teamArgs, role, checked.expiresOn, user.id, now, now, now),
  );
  if (orgError) return fail(orgError);
  return ok(toAdminUser(ctx, await getUser(db, id)), '사전 계정이 등록되었습니다.');
}
