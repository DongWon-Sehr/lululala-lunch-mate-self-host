import { randomUUID } from 'node:crypto';
import { nowIso } from '../db.js';
import { ok, thrown } from './util.js';

export async function apiGetMyTutorials({ db, user }) {
  return ok((await db.prepare('SELECT feature FROM tutorial WHERE email = ? AND dismissed = 1').bind(user.email).all()).results.map((r) => r.feature), null);
}

export async function apiDismissTutorial({ db, user }, feature) {
  if (!feature) return thrown('feature key가 없습니다.');
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO tutorial (id, email, feature, dismissed, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)
       ON CONFLICT (email, feature) DO UPDATE SET dismissed = 1, updated_at = excluded.updated_at`,
    )
    .bind(randomUUID(), user.email, String(feature), now, now)
    .run();
  return ok({ feature }, '저장 완료');
}
