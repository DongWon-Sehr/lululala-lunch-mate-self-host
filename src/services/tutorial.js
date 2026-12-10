import { randomUUID } from 'node:crypto';
import { nowIso } from '../db.js';
import { ok, thrown } from './util.js';

export function apiGetMyTutorials({ db, user }) {
  return ok(db.prepare('SELECT feature FROM tutorial WHERE email = ? AND dismissed = 1').all(user.email).map((r) => r.feature), null);
}

export function apiDismissTutorial({ db, user }, feature) {
  if (!feature) return thrown('feature key가 없습니다.');
  const now = nowIso();
  db.prepare(
    `INSERT INTO tutorial (id, email, feature, dismissed, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)
     ON CONFLICT (email, feature) DO UPDATE SET dismissed = 1, updated_at = excluded.updated_at`,
  ).run(randomUUID(), user.email, String(feature), now, now);
  return ok({ feature }, '저장 완료');
}
