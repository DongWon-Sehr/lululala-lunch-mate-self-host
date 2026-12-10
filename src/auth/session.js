import { createHash, randomBytes, randomUUID } from 'node:crypto';

export const SESSION_SLIDING_DAYS = 7;
export const SESSION_ABSOLUTE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const ROLE_RANK = { GUEST: 0, MEMBER: 1, ADMIN: 2, SUPER_ADMIN: 3 };
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** Today's date in KST as YYYY-MM-DD, computed without relying on the process TZ. */
export const todayKst = (now = new Date()) => new Date(now.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);

/** A real calendar date written as YYYY-MM-DD ('2027-06-31' is false). */
export const isDateString = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

/** A GUEST may use the service through the end of expires_on (KST); NULL means no end date. */
export const isExpiredGuest = (user, now = new Date()) =>
  user.role === 'GUEST' && user.expires_on != null && user.expires_on < todayKst(now);

export const hashSessionToken = (rawToken) => createHash('sha256').update(rawToken).digest('hex');

export function createSession(db, { userId, ip = null, userAgent = null, now = new Date() }) {
  const rawToken = randomBytes(32).toString('base64url');
  db.prepare(
    `INSERT INTO sessions (id, user_id, token_hash, expires_at, absolute_expires_at, ip, user_agent, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    userId,
    hashSessionToken(rawToken),
    new Date(now.getTime() + SESSION_SLIDING_DAYS * DAY_MS).toISOString(),
    new Date(now.getTime() + SESSION_ABSOLUTE_DAYS * DAY_MS).toISOString(),
    ip,
    userAgent,
    now.toISOString(),
  );
  // Cookie lives until the absolute expiry; the server-side sliding expires_at is the real control.
  return { rawToken, maxAgeSec: SESSION_ABSOLUTE_DAYS * 24 * 60 * 60 };
}

/** Returns the APPROVED user row plus session_id, or null. */
export function loadUserBySessionToken(db, rawToken, now = new Date()) {
  if (!rawToken) return null;
  const iso = now.toISOString();
  const row = db
    .prepare(
      `SELECT s.id AS session_id, s.expires_at, s.absolute_expires_at, u.*
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ? AND s.absolute_expires_at > ?`,
    )
    .get(hashSessionToken(rawToken), iso, iso);
  if (!row || row.status !== 'APPROVED' || isExpiredGuest(row, now)) return null;

  const target = Math.min(now.getTime() + SESSION_SLIDING_DAYS * DAY_MS, Date.parse(row.absolute_expires_at));
  if (target - Date.parse(row.expires_at) > DAY_MS) {
    db.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').run(new Date(target).toISOString(), row.session_id);
  }
  return row;
}

export function revokeSession(db, sessionId, now = new Date()) {
  db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now.toISOString(), sessionId);
}

export function revokeAllUserSessions(db, userId, now = new Date()) {
  db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now.toISOString(), userId);
}

/** Deletes expired or revoked sessions (they hold IP/User-Agent); returns the number removed. */
export function purgeExpiredSessions(db, now = new Date()) {
  const iso = now.toISOString();
  return Number(
    db.prepare('DELETE FROM sessions WHERE revoked_at IS NOT NULL OR expires_at <= ? OR absolute_expires_at <= ?').run(iso, iso).changes,
  );
}

/** Disables APPROVED guests past their end date and revokes their sessions; returns the number disabled. */
export function disableExpiredGuests(db, now = new Date()) {
  const ids = db
    .prepare(`SELECT id FROM users WHERE role = 'GUEST' AND status = 'APPROVED' AND expires_on IS NOT NULL AND expires_on < ?`)
    .all(todayKst(now))
    .map((r) => r.id);
  for (const id of ids) {
    db.prepare(`UPDATE users SET status = 'DISABLED', updated_at = ? WHERE id = ?`).run(now.toISOString(), id);
    revokeAllUserSessions(db, id, now);
  }
  return ids.length;
}

export const hasRole =(user, minRole) => ROLE_RANK[user.role] >= ROLE_RANK[minRole];
export const isSuperAdmin = (user) => user.role === 'SUPER_ADMIN';

/**
 * SUPER_ADMIN_EMAILS → SUPER_ADMIN (PENDING/APPROVED become APPROVED; REJECTED/DISABLED untouched).
 * Grant only: SUPER_ADMINs not listed (e.g. granted in the app) are left alone.
 */
export function applySuperAdmins(db, emails, now = new Date()) {
  const iso = now.toISOString();
  const list = JSON.stringify(emails);
  db.prepare(
    `UPDATE users SET role = 'SUPER_ADMIN', status = 'APPROVED', approved_at = COALESCE(approved_at, ?), updated_at = ?
     WHERE email IN (SELECT value FROM json_each(?)) AND status IN ('PENDING','APPROVED') AND role <> 'SUPER_ADMIN'`,
  ).run(iso, iso, list);
}
